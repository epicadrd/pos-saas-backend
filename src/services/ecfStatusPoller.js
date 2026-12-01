import { Op } from "sequelize";
import { FiscalNumberUsage } from "../models/index.js";
import {
  getECFStatusesBatchFromMSeller,
  getECFStatusFromMSeller,
  getMSellerEnvironment,
} from "./msellerService.js";
import {
  applyFiscalUsageResult,
  nextStatusCheckDelay,
  resendFiscalUsage,
} from "./ecfEmissionService.js";
import { applyPendingFiscalNotes } from "../controllers/fiscalNoteController.js";
import { logger } from "../utils/secureLogger.js";

/*
 * Seguimiento automático de los e-CF sin respuesta final:
 * - Consulta su estado en lote (hasta 100 por solicitud) según el ritmo
 *   de cada número (nextCheckAt), no en un bucle fijo.
 * - Reenvía con el mismo número los que nunca llegaron a MSeller.
 * - No consulta los que ya tienen estado final.
 * Así una intermitencia de la DGII se resuelve sola, sin que el cliente
 * tenga que reintentar ni rehacer documentos.
 */

const POLL_INTERVAL_MS = 60 * 1000;
const BATCH_SIZE = 100;
const MAX_DUE_PER_CYCLE = 500;
const MAX_AGE_MS = 15 * 24 * 60 * 60 * 1000;
// Un envío en curso (hasta 90 s) no se toca
const SEND_IN_PROGRESS_MS = 2 * 60 * 1000;
const MAX_AUTO_RESENDS = 40;
const RETRY_AFTER_ERROR_MS = 5 * 60 * 1000;

let running = false;
let batchSupported = true;

const hasDocumentData = (doc) =>
  Boolean(doc && typeof doc === "object" && (doc.ncf || doc.ecf || doc.securityCode || doc.status));

// Respuesta de MSeller por e-NCF; found=false cuando no lo tiene
const fetchStatuses = async (tenantId, eNcfs) => {
  if (batchSupported) {
    try {
      const data = await getECFStatusesBatchFromMSeller(tenantId, eNcfs);
      const results = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : null;

      if (results) {
        return new Map(
          results.map((entry) => {
            const doc = entry?.data && typeof entry.data === "object" ? { ...entry.data } : {};
            if (entry?.status) doc.status = entry.status;

            const ecf = String(entry?.ecf || doc.ecf || doc.ncf || "").toUpperCase();
            const found = entry?.found !== false && hasDocumentData(doc);

            return [ecf, found ? doc : null];
          })
        );
      }

      logger.warn("ECF_BATCH_UNEXPECTED_RESPONSE", { tenantId });
    } catch (error) {
      const status = error?.response?.status;

      // Sin consulta en lote: se sigue uno por uno
      if (![400, 404, 405].includes(status)) throw error;
      logger.warn("ECF_BATCH_UNSUPPORTED", { tenantId, status });
    }

    batchSupported = false;
  }

  const statuses = new Map();

  for (const eNcf of eNcfs) {
    try {
      const doc = await getECFStatusFromMSeller(tenantId, eNcf);
      statuses.set(eNcf, hasDocumentData(doc) ? doc : null);
    } catch (error) {
      if (error?.response?.status !== 404) throw error;
      statuses.set(eNcf, null);
    }
  }

  return statuses;
};

const later = (ms) => new Date(Date.now() + ms);

const processUsage = async (usage, doc) => {
  const checkCount = (usage.checkCount || 0) + 1;
  const ageMs = Date.now() - new Date(usage.sentAt || usage.reservedAt).getTime();

  if (doc) {
    usage.checkCount = checkCount;
    await usage.update({ checkCount });
    await applyFiscalUsageResult(usage, doc);
    return "synced";
  }

  if (usage.status === "RESERVED") {
    // Nunca llegó a MSeller: se reenvía con el mismo número
    if (usage.attempts >= MAX_AUTO_RESENDS) {
      await usage.update({ checkCount, nextCheckAt: null });
      logger.warn("ECF_AUTO_RESEND_EXHAUSTED", { usageId: usage.id, tenantId: usage.tenantId });
      return "exhausted";
    }

    try {
      await resendFiscalUsage(usage);
      return "resent";
    } catch (error) {
      // Las fallas pasajeras ya quedaron reagendadas por el flujo de emisión
      await usage.reload();

      if (
        usage.status === "RESERVED" &&
        (!usage.nextCheckAt || usage.nextCheckAt <= new Date())
      ) {
        await usage.update({ nextCheckAt: later(15 * 60 * 1000) });
      }

      logger.warn("ECF_AUTO_RESEND_FAILED", {
        usageId: usage.id,
        tenantId: usage.tenantId,
        message: error?.message,
      });
      return "resend_failed";
    }
  }

  // Enviado pero MSeller aún no lo muestra: se vuelve a mirar más tarde
  await usage.update({ checkCount, nextCheckAt: later(nextStatusCheckDelay(checkCount, ageMs)) });
  return "not_found";
};

export const pollPendingECFStatuses = async () => {
  if (running) return;
  running = true;

  try {
    const now = Date.now();
    const usages = await FiscalNumberUsage.findAll({
      where: {
        reservedAt: { [Op.gte]: new Date(now - MAX_AGE_MS) },
        [Op.and]: [
          {
            [Op.or]: [
              { status: "SENT" },
              {
                status: "RESERVED",
                attempts: { [Op.gt]: 0 },
                lastAttemptAt: { [Op.lt]: new Date(now - SEND_IN_PROGRESS_MS) },
              },
            ],
          },
          { [Op.or]: [{ nextCheckAt: null }, { nextCheckAt: { [Op.lte]: new Date(now) } }] },
        ],
      },
      order: [["nextCheckAt", "ASC"], ["id", "ASC"]],
      limit: MAX_DUE_PER_CYCLE,
    });

    const byTenant = new Map();
    for (const usage of usages) {
      if (!byTenant.has(usage.tenantId)) byTenant.set(usage.tenantId, []);
      byTenant.get(usage.tenantId).push(usage);
    }

    const totals = {};

    for (const [tenantId, tenantUsages] of byTenant) {
      let environment;

      try {
        environment = await getMSellerEnvironment(tenantId);
      } catch {
        // Sin credencial utilizable: se vuelve a intentar más tarde
        await Promise.all(
          tenantUsages.map((usage) => usage.update({ nextCheckAt: later(60 * 60 * 1000) }))
        );
        continue;
      }

      // Números de otro entorno (p. ej. pruebas) no se consultan en este
      const current = [];
      for (const usage of tenantUsages) {
        if (usage.environment === environment) current.push(usage);
        else await usage.update({ nextCheckAt: null });
      }

      for (let index = 0; index < current.length; index += BATCH_SIZE) {
        const chunk = current.slice(index, index + BATCH_SIZE);
        let statuses;

        try {
          statuses = await fetchStatuses(tenantId, chunk.map((usage) => usage.eNcf));
        } catch (error) {
          logger.warn("ECF_STATUS_POLL_TENANT_FAILED", { tenantId, message: error?.message });
          await Promise.all(chunk.map((usage) => usage.update({ nextCheckAt: later(RETRY_AFTER_ERROR_MS) })));
          continue;
        }

        for (const usage of chunk) {
          try {
            const outcome = await processUsage(usage, statuses.get(usage.eNcf) || null);
            totals[outcome] = (totals[outcome] || 0) + 1;
          } catch (error) {
            logger.warn("ECF_STATUS_POLL_ITEM_FAILED", {
              usageId: usage.id,
              tenantId,
              message: error?.message,
            });
            await usage.update({ nextCheckAt: later(RETRY_AFTER_ERROR_MS) }).catch(() => null);
          }
        }
      }
    }

    if (usages.length) {
      logger.info("ECF_STATUS_POLL", { checked: usages.length, ...totals });
    }

    // Notas que la DGII aceptó después del envío: se aplican a su factura
    await applyPendingFiscalNotes();
  } catch (error) {
    logger.error("ECF_STATUS_POLL_FAILED", error);
  } finally {
    running = false;
  }
};

// Un aviso de MSeller (webhook) adelanta la consulta de ese e-NCF
export const requestStatusCheck = async ({ tenantId, eNcf }) => {
  if (!tenantId || !eNcf) return 0;

  const [count] = await FiscalNumberUsage.update(
    { nextCheckAt: new Date() },
    {
      where: {
        tenantId,
        eNcf: String(eNcf).toUpperCase(),
        status: { [Op.in]: ["SENT", "RESERVED"] },
      },
    }
  );

  return count;
};

export const startECFStatusPoller = () => {
  if (process.env.ECF_STATUS_POLLING === "false") return;

  setTimeout(pollPendingECFStatuses, 30 * 1000);
  setInterval(pollPendingECFStatuses, POLL_INTERVAL_MS).unref();
};
