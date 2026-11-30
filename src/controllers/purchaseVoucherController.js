import {
  sequelize,
  Expense,
  PurchaseVoucher,
  Supplier,
} from "../models/index.js";
import {
  emitPurchaseVoucherECF,
  getEmissionTenant,
  refreshPurchaseVoucherStatus,
} from "../services/ecfEmissionService.js";
import { todayInDR } from "../services/fiscalSequenceService.js";
import { logActivity } from "../utils/activityLogger.js";
import { sanitizeString, sanitizeNumber, sanitizeInteger } from "../utils/sanitize.js";

/*
 * Comprobantes de compras (E41). Al crearlo se registra el gasto y se
 * envía a la DGII; si el envío falla, se reintenta desde la lista.
 */

const ITBIS_RATES = [0, 16, 18];
// ITBIS retenido a personas físicas: 100% (Norma 08-04) o 30% (Norma 02-05)
const ITBIS_RETENTION_RATES = [0, 30, 100];
// ISR retenido (art. 309): solo sobre servicios
const ISR_RETENTION_RATES = [0, 3, 10, 15];
const PAYMENT_METHODS = ["cash", "card", "transfer", "check", "credit", "other"];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;
const digitsOnly = (value) => String(value || "").replace(/\D/g, "");

class PurchaseVoucherError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const parseRate = (value, allowed, label, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  const rate = Number(value);
  if (!allowed.includes(rate)) {
    throw new PurchaseVoucherError(`${label}: elige ${allowed.map((r) => `${r}%`).join(", ")}.`);
  }
  return rate;
};

const parseLines = (items, { itbisRetentionRate, isrRetentionRate }) => {
  if (!Array.isArray(items) || !items.length) {
    throw new PurchaseVoucherError("Agrega al menos una línea al comprobante.");
  }

  if (items.length > 100) {
    throw new PurchaseVoucherError("El comprobante no puede tener más de 100 líneas.");
  }

  return items.map((item, index) => {
    const label = `Línea ${index + 1}`;
    const productName = sanitizeString(item.productName, 80)?.trim();
    const kind = item.kind === "service" ? "service" : "good";
    const quantity = sanitizeNumber(item.quantity);
    const unitPrice = roundMoney(sanitizeNumber(item.unitPrice));
    const taxRate = Number(item.taxRate || 0);

    if (!productName) throw new PurchaseVoucherError(`${label}: escribe la descripción.`);
    if (!(quantity > 0)) throw new PurchaseVoucherError(`${label}: la cantidad debe ser mayor que cero.`);
    if (!(unitPrice > 0)) throw new PurchaseVoucherError(`${label}: el precio debe ser mayor que cero.`);
    if (!ITBIS_RATES.includes(taxRate)) {
      throw new PurchaseVoucherError(`${label}: el ITBIS debe ser 18%, 16% o exento.`);
    }

    const subtotal = roundMoney(quantity * unitPrice);
    const tax = roundMoney((subtotal * taxRate) / 100);
    const itbisRetention = roundMoney((tax * itbisRetentionRate) / 100);
    const isrRetention =
      kind === "service" ? roundMoney((subtotal * isrRetentionRate) / 100) : 0;

    return {
      productName,
      kind,
      quantity,
      unitPrice,
      subtotal,
      taxRate,
      tax,
      total: roundMoney(subtotal + tax),
      itbisRetention,
      isrRetention,
    };
  });
};

const sumLines = (lines, field) => roundMoney(lines.reduce((acc, line) => acc + line[field], 0));

const buildExpenseNumber = async (tenantId, transaction) => {
  const count = await Expense.count({ where: { tenantId }, transaction });
  return `GAS-${String(count + 1).padStart(6, "0")}`;
};

export const getPurchaseVouchers = async (req, res) => {
  try {
    const vouchers = await PurchaseVoucher.findAll({
      where: { tenantId: req.user.tenantId },
      order: [["createdAt", "DESC"]],
      limit: 200,
    });

    return res.json(vouchers);
  } catch (error) {
    console.log("GET PURCHASE VOUCHERS ERROR:", error);
    return res.status(500).json({ message: "Error obteniendo los comprobantes de compras" });
  }
};

export const createPurchaseVoucher = async (req, res) => {
  try {
    const tenantId = req.user.tenantId;
    const userId = req.user?.id || null;

    const supplierName = sanitizeString(req.body.supplierName, 150)?.trim();
    const supplierRnc = digitsOnly(req.body.supplierRnc);
    const supplierId = sanitizeInteger(req.body.supplierId, 0) || null;
    const voucherDate = sanitizeString(req.body.voucherDate, 10) || todayInDR();
    const paymentStatus = req.body.paymentStatus === "pending" ? "pending" : "paid";
    const dueDate = paymentStatus === "pending" ? sanitizeString(req.body.dueDate, 10) || null : null;
    const paymentMethod = PAYMENT_METHODS.includes(req.body.paymentMethod)
      ? req.body.paymentMethod
      : paymentStatus === "pending"
        ? "credit"
        : "cash";
    const category = sanitizeString(req.body.category, 80)?.trim() || "Compras";
    const notes = sanitizeString(req.body.notes, 255)?.trim() || null;

    // Si la empresa no puede emitir e-CF, no se guarda nada
    await getEmissionTenant(tenantId);

    if (!supplierName) throw new PurchaseVoucherError("Escribe el nombre del proveedor.");

    if (![9, 11].includes(supplierRnc.length)) {
      throw new PurchaseVoucherError(
        "La cédula del proveedor debe tener 11 dígitos (o 9 si es un RNC)."
      );
    }

    if (!DATE_PATTERN.test(voucherDate) || voucherDate > todayInDR()) {
      throw new PurchaseVoucherError("La fecha del comprobante no es válida (no puede ser futura).");
    }

    if (dueDate && (!DATE_PATTERN.test(dueDate) || dueDate < voucherDate)) {
      throw new PurchaseVoucherError("La fecha límite de pago no puede ser antes de la fecha del comprobante.");
    }

    if (supplierId) {
      const supplier = await Supplier.findOne({ where: { id: supplierId, tenantId }, attributes: ["id"] });
      if (!supplier) throw new PurchaseVoucherError("Proveedor no encontrado.", 404);
    }

    const itbisRetentionRate = parseRate(
      req.body.itbisRetentionRate,
      ITBIS_RETENTION_RATES,
      "ITBIS retenido",
      100
    );
    const isrRetentionRate = parseRate(
      req.body.isrRetentionRate,
      ISR_RETENTION_RATES,
      "Retención de ISR",
      10
    );

    const lines = parseLines(req.body.items, { itbisRetentionRate, isrRetentionRate });

    const subtotal = sumLines(lines, "subtotal");
    const tax = sumLines(lines, "tax");
    const total = roundMoney(subtotal + tax);
    const itbisRetention = sumLines(lines, "itbisRetention");
    const isrRetention = sumLines(lines, "isrRetention");
    const netPayable = roundMoney(total - itbisRetention - isrRetention);

    if (total <= 0) throw new PurchaseVoucherError("El comprobante debe tener un monto mayor que cero.");

    const description = `Comprobante de compras: ${lines
      .map((line) => line.productName)
      .join(", ")}`.slice(0, 1000);

    const voucher = await sequelize.transaction(async (transaction) => {
      const expense = await Expense.create(
        {
          tenantId,
          expenseNumber: await buildExpenseNumber(tenantId, transaction),
          category,
          description,
          supplierId,
          supplierName,
          supplierRnc,
          ncf: null,
          expenseDate: voucherDate,
          paymentMethod,
          status: paymentStatus,
          notes,
          subtotal,
          tax,
          total,
          itbisRetention,
          isrRetention,
          createdBy: userId,
          updatedBy: userId,
        },
        { transaction }
      );

      return PurchaseVoucher.create(
        {
          tenantId,
          expenseId: expense.id,
          supplierId,
          supplierName,
          supplierRnc,
          voucherDate,
          paymentStatus,
          dueDate,
          lines,
          itbisRetentionRate,
          isrRetentionRate,
          subtotal,
          tax,
          total,
          itbisRetention,
          isrRetention,
          netPayable,
          notes,
          tipoeCF: "41",
          electronicInvoiceStatus: "Pendiente",
          createdBy: userId,
        },
        { transaction }
      );
    });

    await logActivity({
      tenantId,
      userId,
      module: "gastos",
      action: "CREATE_PURCHASE_VOUCHER",
      description: `${req.user.email} creó un comprobante de compras (E41) a ${supplierName} por RD$${total}`,
      metadata: { voucherId: voucher.id, expenseId: voucher.expenseId, total },
    }).catch(() => null);

    try {
      await emitPurchaseVoucherECF({ tenantId, userId, voucherId: voucher.id });
    } catch (error) {
      await voucher.reload();
      return res.status(error?.statusCode || 400).json({
        message: `El comprobante y su gasto se guardaron, pero no se pudo enviar a la DGII: ${String(
          error?.message || "error desconocido"
        ).replace(/\.+$/, "")}. Puedes reintentarlo desde la lista.`,
        voucher,
      });
    }

    await voucher.reload();

    return res.status(201).json({ message: "Comprobante de compras enviado", voucher });
  } catch (error) {
    console.log("CREATE PURCHASE VOUCHER ERROR:", error);
    return res.status(error.statusCode || 400).json({ message: error.message });
  }
};

export const retryPurchaseVoucher = async (req, res) => {
  try {
    const tenantId = req.user.tenantId;
    const voucher = await PurchaseVoucher.findOne({ where: { id: req.params.id, tenantId } });

    if (!voucher) return res.status(404).json({ message: "Comprobante no encontrado" });

    try {
      await emitPurchaseVoucherECF({ tenantId, userId: req.user?.id || null, voucherId: voucher.id });
    } catch (error) {
      await voucher.reload();
      return res.status(error?.statusCode || 400).json({
        message: error?.message || "No se pudo enviar el comprobante",
        voucher,
      });
    }

    await voucher.reload();
    return res.json({ message: "Comprobante enviado correctamente", voucher });
  } catch (error) {
    console.log("RETRY PURCHASE VOUCHER ERROR:", error);
    return res.status(400).json({ message: error.message });
  }
};

// Consulta el estado en la DGII y devuelve su mensaje (motivo del error)
export const getPurchaseVoucherStatus = async (req, res) => {
  try {
    const result = await refreshPurchaseVoucherStatus({
      tenantId: req.user.tenantId,
      voucherId: req.params.id,
    });

    return res.json(result);
  } catch (error) {
    console.log("PURCHASE VOUCHER STATUS ERROR:", error);
    return res.status(error.statusCode || 400).json({ message: error.message });
  }
};
