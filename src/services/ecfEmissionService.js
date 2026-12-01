import { Op } from "sequelize";
import {
  Tenant,
  Invoice,
  InvoiceItem,
  PosSale,
  PosSaleItem,
  FiscalNote,
  PurchaseVoucher,
  Expense,
  FiscalSequence,
  ElectronicInvoice,
  ElectronicInvoicingRequest,
  FiscalNumberUsage,
  TenantMSellerCredential,
} from "../models/index.js";
import {
  sendECFToMSeller,
  getECFStatusFromMSeller,
  getMSellerEnvironment,
} from "./msellerService.js";
import {
  FiscalNumberError,
  reserveFiscalNumber,
  voidFiscalNumber,
  todayInDR,
  dateOnlyToDGII,
} from "./fiscalSequenceService.js";
import { splitConstructionCents, taxBaseFactor } from "../utils/taxBase.js";
import { markDgiiIncident, noteDgiiResult } from "./dgiiHealth.js";

// A partir de este monto la factura de consumo exige identificar al comprador
const CONSUMER_ID_REQUIRED_FROM = 250000;

const POS_SEND_TIMEOUT_MS = 25000;

const MINUTE = 60 * 1000;

// Un envío sin respuesta se verifica después de este tiempo, para no
// cruzarse con un reintento que el usuario esté haciendo
const UNCERTAIN_GRACE_MS = 5 * MINUTE;

/*
 * Ritmo de consulta de un e-CF sin respuesta final (recomendación de
 * MSeller): pronto al principio y cada vez más espaciado. Las consultas
 * van en lote, así que el costo es por empresa y no por comprobante.
 */
export const nextStatusCheckDelay = (checkCount, ageMs) => {
  const early = [30 * 1000, 2 * MINUTE, 10 * MINUTE];

  if (checkCount < early.length) return early[checkCount];
  if (ageMs < 24 * 60 * MINUTE) return 20 * MINUTE;
  if (ageMs < 72 * 60 * MINUTE) return 60 * MINUTE;

  return 6 * 60 * MINUTE;
};

// Reenvío de un documento que no llegó: 1, 2, 5, 10, 20 y luego cada 30 min
const resendDelay = (attempts) => ([1, 2, 5, 10, 20][attempts - 1] || 30) * MINUTE;

// "Error" en MSeller no es un rechazo: no pudo entregarlo a la DGII y lo
// reintenta solo. Se muestra así para que nadie rehaga el documento.
export const RETRYING_STATUS = "Reintentando envío";

const displayMSellerStatus = (rawStatus) => {
  const text = String(rawStatus || "").trim();
  return /^error$/i.test(text) ? RETRYING_STATUS : text;
};

const DISPLAY_STATUS = {
  RESERVED: "Pendiente",
  FAILED: "Error",
  SENT: "Enviado",
  ACCEPTED: "Aceptado",
  REJECTED: "Rechazado",
  VOIDED: "Anulado",
};

// Tipo de factura de Aventra → tipo de e-CF
export const INVOICE_ECF_TYPES = {
  consumer_final: "32",
  credit_fiscal: "31",
  special_regime: "44",
  government: "45",
};

// Tipos que exigen identificar al comprador con RNC o cédula
const BUYER_REQUIRED_TYPES = {
  31: "La factura de crédito fiscal",
  44: "La factura para regímenes especiales",
  45: "La factura gubernamental",
};

// La DGII no pide fecha de vencimiento de secuencia en estos tipos
const NO_SEQUENCE_EXPIRATION_TYPES = ["32", "34"];

const digitsOnly = (value) => String(value || "").replace(/\D/g, "");

const isValidTaxId = (value) => [9, 11].includes(digitsOnly(value).length);

// Fecha (DD-MM-YYYY) de un instante en hora de República Dominicana
const dateTimeToDGII = (value) => {
  const iso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Santo_Domingo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value ? new Date(value) : new Date());

  return dateOnlyToDGII(iso);
};

/*
 * Estados de MSeller (versión actual y anterior de su API):
 * En Cola, Enviado a la DGII, En Proceso, Aceptado, Aceptado Condicional,
 * Rechazado, No encontrado, Error / RECIBIDO, PROCESANDO, ACEPTADO...
 */
export const mapMSellerStatus = (rawStatus) => {
  const status = String(rawStatus || "").trim().toLowerCase();

  if (!status) return "SENT";
  if (status.startsWith("aceptado") || status === "accepted") return "ACCEPTED";
  if (status.startsWith("rechazado") || status === "rejected") return "REJECTED";

  return "SENT";
};

// El cliente no debe ver el nombre del proveedor en ningún mensaje
// "MSeller: motivo" queda solo como "motivo"; cualquier otra mención
// se presenta como Aventra
const PROVIDER_NAME = /m\s*-?\s*seller(\.app)?/gi;
const PROVIDER_PREFIX = /^\s*m\s*-?\s*seller(\.app)?\s*[:\-–|]\s*/i;

const hideProvider = (text) => {
  const clean = String(text)
    .replace(PROVIDER_PREFIX, "")
    .replace(PROVIDER_NAME, "Aventra")
    .trim();

  return clean
    ? clean.charAt(0).toUpperCase() + clean.slice(1)
    : "Error al procesar el comprobante";
};

const extractErrorMessage = (error) => {
  const data = error?.response?.data;
  let message;

  if (data) {
    if (typeof data === "string") message = data;
    else if (data.message) message = data.message;
    else if (data.error) message = data.error;
    else message = JSON.stringify(data);
  } else {
    message = error?.message || "Error desconocido";
  }

  return hideProvider(String(message).slice(0, 1000));
};

/*
 * "failed": MSeller no registró el documento; se puede reintentar con
 * el mismo número. "uncertain": no sabemos si lo recibió; antes de
 * reenviar hay que consultarlo.
 */
/*
 * - transient: no llegó y es pasajero (sin conexión, cuota, autenticación
 *   caída); se reenvía solo.
 * - uncertain: pudo haber llegado; se verifica antes de reenviar.
 * - failed: MSeller rechazó la solicitud (datos); hay que corregir.
 */
const classifySendError = (error) => {
  const url = String(error?.config?.url || "");
  const isAuthentication = url.includes("/customer/authentication");

  if (error?.response) {
    const status = error.response.status;

    if (status === 429 || status === 408) return "transient";
    // Si falló la autenticación, el documento nunca se envió
    if (isAuthentication) return status >= 500 ? "transient" : "failed";

    return status >= 500 ? "uncertain" : "failed";
  }

  if (isAuthentication) return error?.isAxiosError || error?.request ? "transient" : "failed";

  if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(error?.code)) {
    return "transient";
  }

  if (error?.isAxiosError || error?.request) return "uncertain";

  // Errores locales previos a la llamada (configuración, credenciales)
  return "failed";
};

const extractDgiiMessages = (result) => {
  const responses = Array.isArray(result?.dgiiResponse)
    ? result.dgiiResponse
    : [];

  const messages = [];

  for (const entry of responses) {
    try {
      const parsed = typeof entry === "string" ? JSON.parse(entry) : entry;

      for (const message of parsed?.mensajes || []) {
        if (message?.valor) messages.push(String(message.valor));
      }

      if (parsed?.mensaje) messages.push(String(parsed.mensaje));
    } catch {
      // Respuesta no JSON: se ignora
    }
  }

  return hideProvider([...new Set(messages)].join(" | ").slice(0, 1000));
};

const hasDocumentData = (result) =>
  Boolean(
    result &&
      typeof result === "object" &&
      (result.ncf || result.ecf || result.securityCode || result.status)
  );

// Consulta si MSeller ya tiene el e-NCF. null = no lo tiene.
const lookupInMSeller = async (tenantId, eNcf) => {
  try {
    const result = await getECFStatusFromMSeller(tenantId, eNcf);
    return hasDocumentData(result) ? result : null;
  } catch (error) {
    if (error?.response?.status === 404) return null;

    throw new FiscalNumberError(
      `No se pudo confirmar si el e-NCF ${eNcf} ya fue recibido. Intenta de nuevo en unos minutos; no se reenviará hasta confirmarlo.`,
      503,
      "ECF_UNVERIFIED"
    );
  }
};

const applyMSellerResult = async (usage, result) => {
  const status = mapMSellerStatus(result?.status);
  const isFinal = status === "ACCEPTED" || status === "REJECTED";
  const sentAt = usage.sentAt || new Date();

  noteDgiiResult(usage, result);

  await usage.update({
    status,
    msellerStatus: result?.status ? String(result.status).slice(0, 60) : null,
    sentAt,
    resolvedAt: isFinal ? new Date() : null,
    nextCheckAt: isFinal
      ? null
      : new Date(
          Date.now() +
            nextStatusCheckDelay(usage.checkCount || 0, Date.now() - new Date(sentAt).getTime())
        ),
    lastError:
      status === "REJECTED"
        ? extractDgiiMessages(result) || "Rechazado por la DGII"
        : null,
  });

  return usage;
};

export const getDisplayStatus = (usage, result) =>
  result?.status ? displayMSellerStatus(result.status) : DISPLAY_STATUS[usage.status];

export const getActiveFiscalUsage = (tenantId, documentType, documentId, transaction) =>
  FiscalNumberUsage.findOne({
    where: {
      tenantId,
      documentType,
      documentId,
      status: { [Op.ne]: "VOIDED" },
    },
    order: [["id", "DESC"]],
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });

export const getEmissionTenant = async (tenantId) => {
  const tenant = await Tenant.findByPk(tenantId);

  if (tenant?.country !== "DO") {
    throw new FiscalNumberError(
      "La facturación electrónica solo aplica para República Dominicana."
    );
  }

  const activeRequest = await ElectronicInvoicingRequest.findOne({
    where: { tenantId, status: "active" },
    attributes: ["id"],
  });

  if (!activeRequest) {
    throw new FiscalNumberError(
      "La solicitud de facturación electrónica de esta empresa todavía no ha sido aceptada.",
      403
    );
  }

  if (tenant.electronicInvoicingEnabled !== true) {
    throw new FiscalNumberError(
      "La facturación electrónica está desactivada para esta empresa.",
      403
    );
  }

  // Aventra pausa la emisión desactivando las credenciales
  const activeCredential = await TenantMSellerCredential.findOne({
    where: { tenantId, isActive: true },
    attributes: ["id"],
  });

  if (!activeCredential) {
    throw new FiscalNumberError(
      "La facturación electrónica de esta empresa está pausada. Contacta a soporte de Aventra.",
      403
    );
  }

  if (!isValidTaxId(tenant.rnc)) {
    throw new FiscalNumberError(
      "El RNC de la empresa no es válido. Corrígelo en la configuración de la empresa."
    );
  }

  return tenant;
};

// true si la empresa cumple los requisitos para emitir (sin lanzar error)
export const canTenantEmit = async (tenantId) => {
  try {
    await getEmissionTenant(tenantId);
    return true;
  } catch {
    return false;
  }
};

const validateBuyer = ({ tipoECF, customerRnc, customerName, total }) => {
  const documentLabel = BUYER_REQUIRED_TYPES[tipoECF];

  if (documentLabel) {
    if (!isValidTaxId(customerRnc)) {
      throw new FiscalNumberError(
        `${documentLabel} requiere un RNC (9 dígitos) o cédula (11 dígitos) válido del cliente.`
      );
    }

    if (!String(customerName || "").trim()) {
      throw new FiscalNumberError(
        `${documentLabel} requiere el nombre o razón social del cliente.`
      );
    }
  }

  if (
    tipoECF === "32" &&
    Number(total) >= CONSUMER_ID_REQUIRED_FROM &&
    !isValidTaxId(customerRnc)
  ) {
    throw new FiscalNumberError(
      "Las facturas de consumo desde RD$250,000 requieren el RNC o la cédula del cliente."
    );
  }
};

/*
 * Validación en caja, antes de registrar la venta: lo que impediría
 * emitir el e-CF se corrige en el momento y no después de cobrar.
 */
export const validatePosSaleBeforeCharge = ({
  receiptType,
  customerRnc,
  customerName,
  total,
  taxEnabled,
  taxRate,
}) => {
  validateBuyer({
    tipoECF: receiptType === "credit_fiscal" ? "31" : "32",
    customerRnc,
    customerName,
    total,
  });

  if (taxEnabled && !isSupportedItbisRate(taxRate)) {
    throw new FiscalNumberError(
      `La tasa de ITBIS configurada (${taxRate}%) no es válida para facturación electrónica. Usa 18% o 16% en la configuración de la empresa.`
    );
  }
};

const buildBuyer = ({ tipoECF, customerRnc, customerName }) => {
  if (isValidTaxId(customerRnc)) {
    return {
      RNCComprador: digitsOnly(customerRnc),
      RazonSocialComprador:
        String(customerName || "").trim() ||
        (tipoECF === "32" ? "Consumidor Final" : ""),
    };
  }

  return {
    RNCComprador: "00000000000",
    RazonSocialComprador: "Consumidor Final",
  };
};

const buildIdDoc = ({
  tipoECF,
  eNcf,
  sequence,
  tipoPago,
  fechaLimitePago,
  indicadorNotaCredito,
}) => {
  const idDoc = { TipoeCF: tipoECF, eNCF: eNcf };

  if (!NO_SEQUENCE_EXPIRATION_TYPES.includes(tipoECF)) {
    idDoc.FechaVencimientoSecuencia = dateOnlyToDGII(sequence.expirationDate);
  }

  // Solo la nota de crédito: 0 hasta 30 días después de la factura, 1 después
  if (indicadorNotaCredito !== undefined) {
    idDoc.IndicadorNotaCredito = indicadorNotaCredito;
  }

  return {
    ...idDoc,
    IndicadorEnvioDiferido: "1",
    IndicadorMontoGravado: "0",
    TipoIngresos: "01",
    TipoPago: tipoPago,
    // A crédito la DGII exige la fecha límite de pago
    ...(tipoPago === "2" && fechaLimitePago
      ? { FechaLimitePago: dateOnlyToDGII(fechaLimitePago) }
      : {}),
    // Sin TotalPaginas: la DGII solo lo acepta junto con la sección
    // Paginación y con valor > 1; enviarlo en 1 deja el e-CF en
    // "Aceptado Condicional" (código 1193)
  };
};

/*
 * Verifica que el e-CF de la factura cuadre con lo facturado antes de
 * reservar un número. Cada línea conserva su propia tasa: una factura
 * puede mezclar productos exentos, al 18% y al 16%.
 * Las retenciones no forman parte del e-CF 31/32: las aplica el
 * comprador, así que el monto total es subtotal + ITBIS.
 */
const prepareInvoiceDocument = (invoice, items) => {
  if (!items.length) {
    throw new FiscalNumberError("La factura no tiene productos.");
  }

  // 1 normal; 0.1 con ITBIS sobre el 10% (Norma 07-07)
  const baseFactor = taxBaseFactor(invoice.taxBasePercent);

  const lines = items.map((item, index) => {
    const quantity = Number(item.quantity || 0);
    const unitPrice = Number(item.unitPrice || 0);
    const grossCents = Math.round(quantity * unitPrice * 100);
    const discountCents = toCents(item.discount);
    const amountCents = toCents(item.subtotal);
    const taxCents = toCents(item.tax);
    const rate = item.isTaxable === false ? 0 : Number(item.taxRate || 0);
    const label = `Línea ${index + 1} (${item.productName || "producto"})`;

    if (Math.abs(grossCents - discountCents - amountCents) > 1) {
      throw new FiscalNumberError(
        `${label}: el monto no cuadra con cantidad, precio y descuento; no se envió a la DGII para no gastar un e-NCF. Contacta a soporte.`
      );
    }

    if (rate !== 0 && !isSupportedItbisRate(rate)) {
      throw new FiscalNumberError(
        `${label}: la tasa de ITBIS ${rate}% no es válida para la DGII (solo 18% o 16%). Revisa la configuración de impuestos.`
      );
    }

    if (Math.abs(Math.round((amountCents * rate * baseFactor) / 100) - taxCents) > 1) {
      throw new FiscalNumberError(
        `${label}: el ITBIS no corresponde al ${rate}%${
          baseFactor === 1 ? "" : " sobre el 10%"
        } del monto; no se envió a la DGII para no gastar un e-NCF. Contacta a soporte.`
      );
    }

    return { item, quantity, unitPrice, discountCents, amountCents, taxCents, rate };
  });

  const taxableCents = lines.reduce((acc, line) => acc + line.amountCents, 0);
  const taxCents = lines.reduce((acc, line) => acc + line.taxCents, 0);
  const totalCents = taxableCents + taxCents;

  const mismatch =
    Math.abs(taxableCents - toCents(invoice.subtotal)) > 1 ||
    Math.abs(taxCents - toCents(invoice.tax)) > 1;

  if (mismatch) {
    throw new FiscalNumberError(
      "Los montos de esta factura no cuadran entre sí; no se envió a la DGII para no gastar un e-NCF. Contacta a soporte."
    );
  }

  if (totalCents <= 0) {
    throw new FiscalNumberError("No se puede emitir un e-CF de una factura en cero.");
  }

  return { lines, totalCents };
};

/*
 * Norma 07-07 (ITBIS sobre el 10%): cada línea gravada se envía como dos
 * ítems, la parte exenta (90%) y la parte gravada (10%) con el ITBIS de la
 * línea, como indica la DGII en el Informe Técnico e-CF (sección 16).
 * Las líneas exentas quedan igual. El total no cambia.
 */
const splitConstructionLines = (document) => {
  const lines = document.lines.flatMap((line) => {
    if (line.rate === 0) return [line];

    const { taxedCents, exemptCents } = splitConstructionCents(line.amountCents);
    const name = String(line.item.productName || "Producto").slice(0, 60);
    const part = (cents, suffix, rate, taxCents) => ({
      ...line,
      item: { ...line.item, productName: `${name} (${suffix})` },
      quantity: 1,
      unitPrice: fromCents(cents),
      discountCents: 0,
      amountCents: cents,
      taxCents,
      rate,
    });

    return [
      part(exemptCents, "90% exento", 0, 0),
      part(taxedCents, "10% gravado", line.rate, line.taxCents),
    ].filter((item) => item.amountCents > 0);
  });

  return { ...document, lines };
};

// Agrupa las líneas por tasa para los totales del e-CF
const sumByRate = (lines) => {
  const groups = { exemptCents: 0, rates: {} };

  for (const line of lines) {
    if (line.rate === 0) {
      groups.exemptCents += line.amountCents;
      continue;
    }

    const group = groups.rates[line.rate] || { baseCents: 0, taxCents: 0 };
    group.baseCents += line.amountCents;
    group.taxCents += line.taxCents;
    groups.rates[line.rate] = group;
  }

  return groups;
};

/*
 * Totales del e-CF en el orden del esquema XML de la DGII:
 * gravados por tasa, exento, tasas, ITBIS por tasa y monto total.
 */
const formatTotals = ({ exemptCents, rates }, totalCents) => {
  const taxed = Object.entries(rates)
    .map(([rate, group]) => ({ rate: Number(rate), n: ITBIS_INDICATORS[rate], ...group }))
    .sort((a, b) => a.n.localeCompare(b.n));

  const totals = {};

  if (taxed.length) {
    totals.MontoGravadoTotal = fromCents(taxed.reduce((acc, g) => acc + g.baseCents, 0));
    for (const g of taxed) totals[`MontoGravadoI${g.n}`] = fromCents(g.baseCents);
  }

  if (exemptCents > 0 || !taxed.length) totals.MontoExento = fromCents(exemptCents);

  if (taxed.length) {
    for (const g of taxed) totals[`ITBIS${g.n}`] = g.rate;
    totals.TotalITBIS = fromCents(taxed.reduce((acc, g) => acc + g.taxCents, 0));
    for (const g of taxed) totals[`TotalITBIS${g.n}`] = fromCents(g.taxCents);
  }

  totals.MontoTotal = fromCents(totalCents);

  return totals;
};

const buildItem = (line, index) => ({
  NumeroLinea: String(index + 1),
  IndicadorFacturacion: line.rate === 0 ? EXEMPT_INDICATOR : ITBIS_INDICATORS[line.rate],
  NombreItem: String(line.item.productName || "Producto").slice(0, 80),
  IndicadorBienoServicio: "1",
  CantidadItem: line.quantity,
  UnidadMedida: "43",
  PrecioUnitarioItem: line.unitPrice,
  ...(line.discountCents > 0
    ? {
        DescuentoMonto: fromCents(line.discountCents),
        TablaSubDescuento: {
          SubDescuento: [
            {
              TipoSubDescuento: "$",
              MontoSubDescuento: fromCents(line.discountCents),
            },
          ],
        },
      }
    : {}),
  ...(line.foreign
    ? {
        OtraMonedaDetalle: {
          PrecioOtraMoneda: line.foreign.unitPrice,
          ...(line.foreign.discountCents > 0
            ? { DescuentoOtraMoneda: fromCents(line.foreign.discountCents) }
            : {}),
          MontoItemOtraMoneda: fromCents(line.foreign.amountCents),
        },
      }
    : {}),
  MontoItem: fromCents(line.amountCents),
});

/*
 * Factura en otra moneda: la DGII recibe los montos en pesos (calculados
 * con la tasa) y la sección OtraMoneda con los montos originales.
 */
const convertDocumentCurrency = (document, { currency, exchangeRate }) => {
  if (!currency || currency === "DOP") return document;

  const rate = Number(exchangeRate);

  if (!(rate > 0)) {
    throw new FiscalNumberError(
      `El documento está en ${currency}: indica la tasa de cambio para poder enviarlo a la DGII.`
    );
  }

  const lines = document.lines.map((line) => {
    const unitPrice = Math.round(line.unitPrice * rate * 10000) / 10000;
    const discountCents = Math.round(line.discountCents * rate);
    const amountCents = Math.round(line.quantity * unitPrice * 100) - discountCents;

    return {
      ...line,
      unitPrice,
      discountCents,
      amountCents,
      taxCents: Math.round((amountCents * line.rate) / 100),
      foreign: line,
    };
  });

  return {
    lines,
    totalCents: lines.reduce((acc, line) => acc + line.amountCents + line.taxCents, 0),
    foreign: { currency, rate, document },
  };
};

// Sección OtraMoneda en el orden del esquema de la DGII
const buildOtherCurrency = (document) => {
  if (!document.foreign) return null;

  const { currency, rate, document: original } = document.foreign;
  const { exemptCents, rates } = sumByRate(original.lines);
  const taxed = Object.entries(rates)
    .map(([itbis, group]) => ({ n: ITBIS_INDICATORS[itbis], ...group }))
    .sort((a, b) => a.n.localeCompare(b.n));

  const totals = { TipoMoneda: currency, TipoCambio: rate.toFixed(4) };

  if (taxed.length) {
    totals.MontoGravadoTotalOtraMoneda = fromCents(taxed.reduce((acc, g) => acc + g.baseCents, 0));
    for (const g of taxed) totals[`MontoGravado${g.n}OtraMoneda`] = fromCents(g.baseCents);
  }

  if (exemptCents > 0 || !taxed.length) totals.MontoExentoOtraMoneda = fromCents(exemptCents);

  if (taxed.length) {
    totals.TotalITBISOtraMoneda = fromCents(taxed.reduce((acc, g) => acc + g.taxCents, 0));
    for (const g of taxed) totals[`TotalITBIS${g.n}OtraMoneda`] = fromCents(g.taxCents);
  }

  totals.MontoTotalOtraMoneda = fromCents(original.totalCents);

  return totals;
};

const buildInvoicePayload = ({ invoice, tenant, document, tipoECF, eNcf, sequence }) => ({
  ECF: {
    Encabezado: {
      Version: "1.0",
      IdDoc: buildIdDoc({
        tipoECF,
        eNcf,
        sequence,
        tipoPago: Number(invoice.balance || 0) > 0 ? "2" : "1",
        // Sin vencimiento registrado, el pago vence el día de la factura
        fechaLimitePago: invoice.dueDate || invoice.invoiceDate || todayInDR(),
      }),
      Emisor: {
        RNCEmisor: digitsOnly(tenant.rnc),
        RazonSocialEmisor: tenant.legalName || tenant.businessName,
        DireccionEmisor: tenant.address || "Direccion no especificada",
        FechaEmision: invoice.invoiceDate
          ? dateOnlyToDGII(invoice.invoiceDate)
          : dateOnlyToDGII(todayInDR()),
      },
      Comprador: buildBuyer({
        tipoECF,
        customerRnc: invoice.customerRnc,
        customerName: invoice.customerName,
      }),
      Totales: formatTotals(sumByRate(document.lines), document.totalCents),
      ...(document.foreign ? { OtraMoneda: buildOtherCurrency(document) } : {}),
    },
    DetallesItems: {
      Item: document.lines.map(buildItem),
    },
    FechaHoraFirma: "",
  },
});


// Tasas de ITBIS válidas para e-CF y su indicador de facturación
const ITBIS_INDICATORS = { 18: "1", 16: "2" };
const EXEMPT_INDICATOR = "4";

const toCents = (value) => Math.round(Number(value || 0) * 100);
const fromCents = (cents) => cents / 100;

// Tasa aplicada en la venta, deducida de lo que realmente se cobró
const detectItbisRate = (taxableCents, taxCents) => {
  if (taxCents === 0) return 0;

  for (const rate of Object.keys(ITBIS_INDICATORS).map(Number)) {
    if (Math.abs(Math.round((taxableCents * rate) / 100) - taxCents) <= 1) {
      return rate;
    }
  }

  return null;
};

/*
 * Líneas del e-CF de una venta POS. El descuento general de la venta
 * no se guarda por producto: se reparte en proporción al monto de cada
 * línea, al centavo, para que la suma de las líneas sea exactamente el
 * monto cobrado.
 */
const buildPosSaleLines = (sale, items) => {
  const lines = items.map((item) => {
    const quantity = Number(item.quantity || 0);
    const unitPrice = Number(item.unitPrice || 0);
    const grossCents = Math.round(quantity * unitPrice * 100);
    const discountCents = Math.min(toCents(item.discountAmount), grossCents);

    return {
      item,
      quantity,
      unitPrice,
      grossCents,
      discountCents,
      baseCents: grossCents - discountCents,
    };
  });

  const lineDiscountCents = lines.reduce((acc, line) => acc + line.discountCents, 0);
  const baseCents = lines.reduce((acc, line) => acc + line.baseCents, 0);
  const orderDiscountCents = Math.max(0, toCents(sale.discountTotal) - lineDiscountCents);

  if (orderDiscountCents > baseCents) {
    throw new FiscalNumberError(
      "El descuento de la venta es mayor que el monto de los productos; no se puede emitir el e-CF."
    );
  }

  const shares = lines.map((line) =>
    baseCents ? Math.floor((line.baseCents * orderDiscountCents) / baseCents) : 0
  );

  // Los centavos que sobran del reparto van a las líneas de mayor monto
  let remainder = orderDiscountCents - shares.reduce((acc, share) => acc + share, 0);
  const byAmount = lines
    .map((_, index) => index)
    .sort((a, b) => lines[b].baseCents - lines[a].baseCents);

  for (let k = 0; remainder > 0; k = (k + 1) % byAmount.length) {
    const index = byAmount[k];

    if (shares[index] < lines[index].baseCents) {
      shares[index] += 1;
      remainder -= 1;
    }
  }

  return lines.map((line, index) => {
    const discountCents = line.discountCents + shares[index];
    return { ...line, discountCents, amountCents: line.grossCents - discountCents };
  });
};

/*
 * Verifica que el e-CF cuadre con lo cobrado antes de reservar un
 * número: un documento que no cuadra sería rechazado y gastaría un e-NCF.
 */
const preparePosSaleDocument = (sale, items) => {
  if (!items.length) {
    throw new FiscalNumberError("La venta no tiene productos.");
  }

  const lines = buildPosSaleLines(sale, items);
  const taxableCents = lines.reduce((acc, line) => acc + line.amountCents, 0);
  const taxCents = toCents(sale.taxTotal);
  const totalCents = taxableCents + taxCents;

  const mismatch =
    Math.abs(taxableCents - (toCents(sale.subtotal) - toCents(sale.discountTotal))) > 1 ||
    Math.abs(totalCents - toCents(sale.total)) > 1;

  if (mismatch) {
    throw new FiscalNumberError(
      "Los montos de esta venta no cuadran entre sí; no se envió a la DGII para no gastar un e-NCF. Contacta a soporte."
    );
  }

  if (totalCents <= 0) {
    throw new FiscalNumberError("No se puede emitir un e-CF de una venta en cero.");
  }

  const rate = detectItbisRate(taxableCents, taxCents);

  if (rate === null) {
    throw new FiscalNumberError(
      "El ITBIS cobrado en esta venta no corresponde al 18% ni al 16%. Revisa la tasa de ITBIS de la empresa."
    );
  }

  return { lines, rate, taxableCents, taxCents, totalCents };
};

// Para validar en caja antes de cobrar
export const isSupportedItbisRate = (rate) =>
  Object.prototype.hasOwnProperty.call(ITBIS_INDICATORS, Number(rate));

const buildPosSaleTotals = ({ rate, taxableCents, taxCents, totalCents }) =>
  formatTotals(
    rate === 0
      ? { exemptCents: taxableCents, rates: {} }
      : { exemptCents: 0, rates: { [rate]: { baseCents: taxableCents, taxCents } } },
    totalCents
  );

const buildPosSalePayload = ({ sale, tenant, document, tipoECF, eNcf, sequence }) => {
  const indicator = document.rate === 0 ? EXEMPT_INDICATOR : ITBIS_INDICATORS[document.rate];

  return {
    ECF: {
      Encabezado: {
        Version: "1.0",
        IdDoc: buildIdDoc({ tipoECF, eNcf, sequence, tipoPago: "1" }),
        Emisor: {
          RNCEmisor: digitsOnly(tenant.rnc),
          RazonSocialEmisor: tenant.legalName || tenant.businessName,
          DireccionEmisor: tenant.address || "Direccion no especificada",
          FechaEmision: dateTimeToDGII(sale.createdAt),
        },
        Comprador: buildBuyer({
          tipoECF,
          customerRnc: sale.customerRnc,
          customerName: sale.customerName,
        }),
        Totales: buildPosSaleTotals(document),
      },
      DetallesItems: {
        Item: document.lines.map((line, index) => ({
          NumeroLinea: String(index + 1),
          IndicadorFacturacion: indicator,
          NombreItem: String(line.item.productName || "Producto").slice(0, 80),
          IndicadorBienoServicio: "1",
          CantidadItem: line.quantity,
          UnidadMedida: "43",
          PrecioUnitarioItem: line.unitPrice,
          ...(line.discountCents > 0
            ? {
                DescuentoMonto: fromCents(line.discountCents),
                TablaSubDescuento: {
                  SubDescuento: [
                    {
                      TipoSubDescuento: "$",
                      MontoSubDescuento: fromCents(line.discountCents),
                    },
                  ],
                },
              }
            : {}),
          MontoItem: fromCents(line.amountCents),
        })),
      },
      FechaHoraFirma: "",
    },
  };
};

const getEnvironmentOrFail = async (tenantId) => {
  try {
    return await getMSellerEnvironment(tenantId);
  } catch (error) {
    console.log("ECF ENVIRONMENT ERROR:", tenantId, error.message);

    throw new FiscalNumberError(
      "La facturación electrónica de esta empresa no está configurada todavía. Contacta a soporte.",
      400,
      "ECF_NOT_CONFIGURED"
    );
  }
};

/*
 * Flujo común: reserva (o reutiliza) el e-NCF, verifica envíos
 * inciertos antes de repetirlos y envía a MSeller.
 */
const emitFiscalDocument = async ({
  tenantId,
  userId,
  documentType,
  documentId,
  tipoECF,
  buildPayload,
  sendOptions,
}) => {
  const environment = await getEnvironmentOrFail(tenantId);

  // Como máximo un reintento: cuando un número incierto resultó no
  // enviado y su secuencia venció, se anula y se toma otro
  for (let round = 0; round < 2; round += 1) {
    const { usage, sequence } = await reserveFiscalNumber({
      tenantId,
      environment,
      tipoECF,
      documentType,
      documentId,
      userId,
    });

    if (usage.status === "SENT" || usage.status === "ACCEPTED") {
      return { usage, result: null, alreadySent: true, environment };
    }

    if (usage.status === "REJECTED") {
      throw new FiscalNumberError(
        `La DGII rechazó el e-NCF ${usage.eNcf}${
          usage.lastError ? `: ${usage.lastError}` : "."
        } Revisa el documento con tu contador antes de volver a facturar.`,
        409,
        "DGII_REJECTED"
      );
    }

    if (usage.status === "RESERVED" && usage.attempts > 0) {
      const existing = await lookupInMSeller(tenantId, usage.eNcf);

      if (existing) {
        await applyMSellerResult(usage, existing);
        return { usage, result: existing, alreadySent: false, environment };
      }

      if (sequence && sequence.expirationDate < todayInDR()) {
        await voidFiscalNumber(usage, "La secuencia venció antes del envío");
        continue;
      }
    }

    const payload = buildPayload({ eNcf: usage.eNcf, sequence });

    // Se registra el intento antes de enviar: si el proceso se cae
    // a mitad, el próximo intento verificará con MSeller primero
    await usage.update({
      attempts: usage.attempts + 1,
      lastAttemptAt: new Date(),
      lastError: null,
      nextCheckAt: new Date(Date.now() + UNCERTAIN_GRACE_MS),
    });

    let result;

    try {
      result = await sendECFToMSeller(tenantId, payload, sendOptions);
    } catch (error) {
      const message = extractErrorMessage(error);

      // Un conflicto suele indicar que MSeller ya tiene este e-NCF
      if (error?.response?.status === 409) {
        const existing = await lookupInMSeller(tenantId, usage.eNcf).catch(() => null);

        if (existing) {
          await applyMSellerResult(usage, existing);
          return { usage, result: existing, alreadySent: false, environment };
        }
      }

      const kind = classifySendError(error);

      if (kind === "uncertain") {
        markDgiiIncident();
        await usage.update({
          lastError: message,
          nextCheckAt: new Date(Date.now() + UNCERTAIN_GRACE_MS),
        });

        throw new FiscalNumberError(
          `No se recibió confirmación para el e-NCF ${usage.eNcf}. Aventra verificará en unos minutos si llegó y, si no, lo reenviará automáticamente con el mismo número.`,
          503,
          "ECF_UNCERTAIN"
        );
      }

      // No llegó por una falla pasajera: queda reservado y se reenvía solo
      if (kind === "transient") {
        markDgiiIncident();
        await usage.update({
          lastError: message,
          nextCheckAt: new Date(Date.now() + resendDelay(usage.attempts)),
        });

        throw new FiscalNumberError(
          `No hubo conexión con el servicio de facturación electrónica. El e-NCF ${usage.eNcf} quedó reservado y Aventra lo enviará automáticamente.`,
          503,
          "ECF_RETRY_SCHEDULED"
        );
      }

      await usage.update({ status: "FAILED", lastError: message });

      throw new FiscalNumberError(
        `No se pudo emitir el comprobante: ${message}`,
        502,
        "ECF_FAILED"
      );
    }

    const returnedNumber = result?.ecf || result?.ncf;

    if (returnedNumber && returnedNumber !== usage.eNcf) {
      console.warn(
        `ECF NUMBER MISMATCH tenant=${tenantId} expected=${usage.eNcf} received=${returnedNumber}`
      );
    }

    await applyMSellerResult(usage, result);

    return { usage, result, alreadySent: false, environment };
  }

  throw new FiscalNumberError(
    "No se pudo asignar un e-NCF válido. Revisa tus rangos en Facturación → Numeración.",
    409,
    "NO_FISCAL_NUMBERS"
  );
};

const markDocumentFailure = async (document, error) => {
  const status =
    ["ECF_UNCERTAIN", "ECF_UNVERIFIED", "ECF_RETRY_SCHEDULED"].includes(error?.code)
      ? "Pendiente"
      : "Error";

  // Un documento ya aceptado no debe perder su estado por un error posterior
  if (document.eNcf && document.dgiiQrUrl) return;

  await document.update({ electronicInvoiceStatus: status }).catch(() => null);
};

const persistInvoiceResult = async ({ invoice, usage, result, environment }) => {
  const displayStatus = getDisplayStatus(usage, result);

  const electronicInvoiceValues = {
    tenantId: invoice.tenantId,
    invoiceId: invoice.id,
    environment,
    documentType: result?.documentType || null,
    eNcf: usage.eNcf,
    internalTrackId: result?.internalTrackId || null,
    securityCode: result?.securityCode || null,
    qrUrl: result?.qr_url || null,
    signedDate: result?.signedDate || null,
    status: displayStatus,
    dgiiResponse: result?.dgiiResponse || null,
    rawResponse: result || null,
  };

  const existing = await ElectronicInvoice.findOne({
    where: { invoiceId: invoice.id, tenantId: invoice.tenantId },
  });

  let electronicInvoice;

  if (existing) {
    // No borrar datos ya recibidos si la consulta trae menos campos
    const updates = Object.fromEntries(
      Object.entries(electronicInvoiceValues).filter(
        ([, value]) => value !== null && value !== undefined
      )
    );
    electronicInvoice = await existing.update(updates);
  } else {
    electronicInvoice = await ElectronicInvoice.create(electronicInvoiceValues);
  }

  await invoice.update({
    eNcf: usage.eNcf,
    tipoeCF: usage.tipoECF,
    dgiiQrUrl: electronicInvoice.qrUrl || invoice.dgiiQrUrl,
    electronicInvoiceStatus: displayStatus,
  });

  return electronicInvoice;
};

export const emitInvoiceECF = async ({ tenantId, userId, invoiceId }) => {
  const tenant = await getEmissionTenant(tenantId);

  const invoice = await Invoice.findOne({
    where: { id: invoiceId, tenantId },
    include: [
      {
        model: InvoiceItem,
        as: "items",
        where: { tenantId },
        required: false,
      },
    ],
  });

  if (!invoice) throw new FiscalNumberError("Factura no encontrada.", 404);

  if (invoice.status === "draft") {
    throw new FiscalNumberError("No puedes emitir e-CF de una factura en borrador.");
  }

  if (invoice.status === "cancelled") {
    throw new FiscalNumberError("No puedes emitir e-CF de una factura anulada.");
  }

  const items = invoice.items || [];

  if (!items.length) {
    throw new FiscalNumberError("La factura no tiene productos.");
  }

  const priorUsage = await getActiveFiscalUsage(tenantId, "invoice", invoice.id);

  // Facturas emitidas antes de la numeración por rangos
  if (!priorUsage && invoice.eNcf) {
    throw new FiscalNumberError(
      `Esta factura ya tiene el e-NCF ${invoice.eNcf}.`,
      409,
      "DOCUMENT_HAS_NUMBER"
    );
  }

  const tipoECF = INVOICE_ECF_TYPES[invoice.invoiceType] || "32";

  try {
    // Antes de reservar el número: un documento que no cuadra gastaría un e-NCF
    const prepared = prepareInvoiceDocument(invoice, items);

    // Se divide antes de convertir de moneda: la conversión recalcula el
    // ITBIS de cada línea con su tasa completa
    const document = convertDocumentCurrency(
      Number(invoice.taxBasePercent) === 10 ? splitConstructionLines(prepared) : prepared,
      invoice
    );

    if (tipoECF === "44" && document.lines.some((line) => line.rate !== 0)) {
      throw new FiscalNumberError(
        "La factura para regímenes especiales va exenta de ITBIS. Crea la factura de nuevo sin ITBIS."
      );
    }

    validateBuyer({
      tipoECF,
      customerRnc: invoice.customerRnc,
      customerName: invoice.customerName,
      total: fromCents(document.totalCents),
    });

    const { usage, result, environment } = await emitFiscalDocument({
      tenantId,
      userId,
      documentType: "invoice",
      documentId: invoice.id,
      tipoECF,
      buildPayload: ({ eNcf, sequence }) =>
        buildInvoicePayload({ invoice, tenant, document, tipoECF, eNcf, sequence }),
    });

    const electronicInvoice = await persistInvoiceResult({
      invoice,
      usage,
      result,
      environment,
    });

    return { invoice, electronicInvoice, usage, response: result };
  } catch (error) {
    await markDocumentFailure(invoice, error);
    throw error;
  }
};

export const emitPosSaleECF = async ({ tenantId, userId, saleId }) => {
  const tenant = await getEmissionTenant(tenantId);

  const sale = await PosSale.findOne({
    where: { id: saleId, tenantId },
    include: [{ model: PosSaleItem, as: "items" }],
  });

  if (!sale) throw new FiscalNumberError("Venta no encontrada.", 404);

  const items = sale.items || [];

  if (!items.length) {
    throw new FiscalNumberError("La venta no tiene productos.");
  }

  const priorUsage = await getActiveFiscalUsage(tenantId, "pos_sale", sale.id);

  if (!priorUsage && sale.eNcf) {
    throw new FiscalNumberError(
      `Esta venta ya tiene el e-NCF ${sale.eNcf}.`,
      409,
      "DOCUMENT_HAS_NUMBER"
    );
  }

  const tipoECF = sale.receiptType === "credit_fiscal" ? "31" : "32";

  try {
    validateBuyer({
      tipoECF,
      customerRnc: sale.customerRnc,
      customerName: sale.customerName,
      total: sale.total,
    });

    const document = preparePosSaleDocument(sale, items);

    const { usage, result } = await emitFiscalDocument({
      tenantId,
      userId,
      documentType: "pos_sale",
      documentId: sale.id,
      tipoECF,
      // En caja no se puede esperar tanto; si no responde queda pendiente
      sendOptions: { timeout: POS_SEND_TIMEOUT_MS },
      buildPayload: ({ eNcf, sequence }) =>
        buildPosSalePayload({ sale, tenant, document, tipoECF, eNcf, sequence }),
    });

    await sale.update({
      eNcf: usage.eNcf,
      tipoeCF: usage.tipoECF,
      dgiiQrUrl: result?.qr_url || sale.dgiiQrUrl,
      securityCode: result?.securityCode || sale.securityCode,
      signedDate: result?.signedDate || sale.signedDate,
      electronicInvoiceStatus: getDisplayStatus(usage, result),
    });

    return { sale, usage, response: result };
  } catch (error) {
    await markDocumentFailure(sale, error);
    throw error;
  }
};

/*
 * Consulta el estado en MSeller y lo guarda en el número y la factura.
 */
export const syncInvoiceECFStatus = async ({ tenantId, electronicInvoice }) => {
  const usage = await getActiveFiscalUsage(
    tenantId,
    "invoice",
    electronicInvoice.invoiceId
  );

  const result = await getECFStatusFromMSeller(tenantId, electronicInvoice.eNcf);

  if (usage && usage.eNcf === electronicInvoice.eNcf && hasDocumentData(result)) {
    await applyMSellerResult(usage, result);
  }

  const displayStatus = result?.status
    ? displayMSellerStatus(result.status)
    : electronicInvoice.status;

  await electronicInvoice.update({
    status: displayStatus,
    dgiiResponse: result?.dgiiResponse || electronicInvoice.dgiiResponse,
    rawResponse: result,
    qrUrl: result?.qr_url || electronicInvoice.qrUrl,
    securityCode: result?.securityCode || electronicInvoice.securityCode,
    signedDate: result?.signedDate || electronicInvoice.signedDate,
  });

  const invoice = await Invoice.findOne({
    where: { id: electronicInvoice.invoiceId, tenantId },
  });

  if (invoice) {
    await invoice.update({
      electronicInvoiceStatus: displayStatus,
      dgiiQrUrl: electronicInvoice.qrUrl || invoice.dgiiQrUrl,
    });
  }

  return { electronicInvoice, response: result };
};

/*
 * Consulta en MSeller un e-NCF ya enviado (o con envío sin confirmar) y
 * guarda el resultado en el número y en su factura o venta.
 * Devuelve false si MSeller no tiene el documento.
 */
export const syncFiscalUsage = async (usage) => {
  const result = await lookupInMSeller(usage.tenantId, usage.eNcf);

  if (!result) return false;

  return applyFiscalUsageResult(usage, result);
};

/*
 * Guarda una respuesta de MSeller (consulta individual, en lote o
 * webhook) en el número y en su documento.
 */
export const applyFiscalUsageResult = async (usage, result) => {
  await applyMSellerResult(usage, result);

  if (usage.documentType === "invoice") {
    const invoice = await Invoice.findOne({
      where: { id: usage.documentId, tenantId: usage.tenantId },
    });

    if (invoice) {
      await persistInvoiceResult({
        invoice,
        usage,
        result,
        environment: usage.environment,
      });
    }
  } else if (usage.documentType === "fiscal_note") {
    const note = await FiscalNote.findOne({
      where: { id: usage.documentId, tenantId: usage.tenantId },
    });

    if (note) await persistFiscalNoteResult({ note, usage, result });
  } else if (usage.documentType === "purchase_voucher") {
    const voucher = await PurchaseVoucher.findOne({
      where: { id: usage.documentId, tenantId: usage.tenantId },
    });

    if (voucher) await persistPurchaseVoucherResult({ voucher, usage, result });
  } else {
    const sale = await PosSale.findOne({
      where: { id: usage.documentId, tenantId: usage.tenantId },
    });

    if (sale) {
      await sale.update({
        eNcf: usage.eNcf,
        tipoeCF: usage.tipoECF,
        dgiiQrUrl: result?.qr_url || sale.dgiiQrUrl,
        securityCode: result?.securityCode || sale.securityCode,
        signedDate: result?.signedDate || sale.signedDate,
        electronicInvoiceStatus: getDisplayStatus(usage, result),
      });
    }
  }

  return true;
};

/* ------------------------------------------------------------------ */
/* Notas de crédito (E34) y de débito (E33)                            */
/* ------------------------------------------------------------------ */

export const NOTE_ECF_TYPES = { credit: "34", debit: "33" };

const daysBetween = (fromIso, toIso) =>
  Math.round(
    (new Date(`${toIso}T00:00:00Z`) - new Date(`${fromIso}T00:00:00Z`)) /
      (24 * 60 * 60 * 1000)
  );

// Las líneas de la nota ya vienen calculadas y validadas
const noteLinesToDocument = (note) => {
  const lines = (note.lines || []).map((line) => ({
    item: { productName: line.productName },
    quantity: Number(line.quantity),
    unitPrice: Number(line.unitPrice),
    discountCents: toCents(line.discount),
    amountCents: toCents(line.subtotal),
    taxCents: toCents(line.tax),
    rate: Number(line.taxRate || 0),
  }));

  const totalCents = lines.reduce(
    (acc, line) => acc + line.amountCents + line.taxCents,
    0
  );

  if (!lines.length || totalCents <= 0) {
    throw new FiscalNumberError("La nota no tiene montos para enviar.");
  }

  return { lines, totalCents };
};

const buildFiscalNotePayload = ({
  note,
  tenant,
  document,
  tipoECF,
  eNcf,
  sequence,
  referenceTipoECF,
}) => ({
  ECF: {
    Encabezado: {
      Version: "1.0",
      IdDoc: buildIdDoc({
        tipoECF,
        eNcf,
        sequence,
        tipoPago: "1",
        indicadorNotaCredito:
          tipoECF === "34"
            ? daysBetween(note.referenceDate, note.noteDate) > 30
              ? "1"
              : "0"
            : undefined,
      }),
      Emisor: {
        RNCEmisor: digitsOnly(tenant.rnc),
        RazonSocialEmisor: tenant.legalName || tenant.businessName,
        DireccionEmisor: tenant.address || "Direccion no especificada",
        FechaEmision: dateOnlyToDGII(note.noteDate),
      },
      Comprador: buildBuyer({
        tipoECF: referenceTipoECF,
        customerRnc: note.customerRnc,
        customerName: note.customerName,
      }),
      Totales: formatTotals(sumByRate(document.lines), document.totalCents),
      ...(document.foreign ? { OtraMoneda: buildOtherCurrency(document) } : {}),
    },
    DetallesItems: {
      Item: document.lines.map(buildItem),
    },
    InformacionReferencia: {
      NCFModificado: note.referenceENcf,
      FechaNCFModificado: dateOnlyToDGII(note.referenceDate),
      CodigoModificacion: note.modificationCode,
      RazonModificacion: String(note.reason).slice(0, 90),
    },
    FechaHoraFirma: "",
  },
});

const persistFiscalNoteResult = async ({ note, usage, result }) => {
  const sequence = await FiscalSequence.findByPk(usage.sequenceId, {
    attributes: ["expirationDate"],
  });

  await note.update({
    eNcf: usage.eNcf,
    dgiiQrUrl: result?.qr_url || note.dgiiQrUrl,
    securityCode: result?.securityCode || note.securityCode,
    signedDate: result?.signedDate || note.signedDate,
    sequenceExpirationDate: sequence?.expirationDate || note.sequenceExpirationDate,
    electronicInvoiceStatus: getDisplayStatus(usage, result),
  });

  return note;
};

export const emitFiscalNoteECF = async ({ tenantId, userId, noteId }) => {
  const tenant = await getEmissionTenant(tenantId);

  const note = await FiscalNote.findOne({ where: { id: noteId, tenantId } });

  if (!note) throw new FiscalNumberError("Nota no encontrada.", 404);

  const tipoECF = note.tipoeCF;
  const referenceTipoECF = note.referenceENcf.slice(1, 3);

  try {
    const document = convertDocumentCurrency(noteLinesToDocument(note), note);

    const { usage, result } = await emitFiscalDocument({
      tenantId,
      userId,
      documentType: "fiscal_note",
      documentId: note.id,
      tipoECF,
      buildPayload: ({ eNcf, sequence }) =>
        buildFiscalNotePayload({
          note,
          tenant,
          document,
          tipoECF,
          eNcf,
          sequence,
          referenceTipoECF,
        }),
    });

    await persistFiscalNoteResult({ note, usage, result });

    return { note, usage, response: result };
  } catch (error) {
    await markDocumentFailure(note, error);
    throw error;
  }
};

/* ------------------------------------------------------------------ */
/* Comprobante de compras (E41)                                        */
/* ------------------------------------------------------------------ */

/*
 * Formato DGII para el tipo 41: el proveedor va en Comprador, la sección
 * Retencion es obligatoria en cada línea (indicador 1 = agente de
 * retención), el ISR retenido solo va en servicios (IndicadorBienoServicio
 * 2) y el ITBIS retenido de una línea exenta va en cero. No llevan
 * IndicadorEnvioDiferido ni TipoIngresos. El MontoTotal no descuenta las
 * retenciones: van aparte en TotalITBISRetenido y TotalISRRetencion.
 */
const voucherLinesToDocument = (voucher) => {
  const lines = (voucher.lines || []).map((line) => ({
    item: { productName: line.productName },
    kind: line.kind === "service" ? "service" : "good",
    quantity: Number(line.quantity),
    unitPrice: Number(line.unitPrice),
    discountCents: 0,
    amountCents: toCents(line.subtotal),
    taxCents: toCents(line.tax),
    rate: Number(line.taxRate || 0),
    itbisRetentionCents: toCents(line.itbisRetention),
    isrRetentionCents: toCents(line.isrRetention),
  }));

  for (const [index, line] of lines.entries()) {
    const label = `Línea ${index + 1} (${line.item.productName || "producto"})`;

    if (Math.abs(Math.round(line.quantity * line.unitPrice * 100) - line.amountCents) > 1) {
      throw new FiscalNumberError(`${label}: el monto no cuadra con cantidad y precio.`);
    }

    if (line.rate !== 0 && !isSupportedItbisRate(line.rate)) {
      throw new FiscalNumberError(`${label}: el ITBIS debe ser 18%, 16% o exento.`);
    }

    if (line.isrRetentionCents > 0 && line.kind !== "service") {
      throw new FiscalNumberError(`${label}: la retención de ISR solo aplica a servicios.`);
    }

    if (line.rate === 0 && line.itbisRetentionCents > 0) {
      throw new FiscalNumberError(`${label}: una línea exenta no lleva ITBIS retenido.`);
    }
  }

  const totalCents = lines.reduce((acc, line) => acc + line.amountCents + line.taxCents, 0);

  if (!lines.length || totalCents <= 0) {
    throw new FiscalNumberError("El comprobante no tiene montos para enviar.");
  }

  return {
    lines,
    totalCents,
    itbisRetentionCents: lines.reduce((acc, line) => acc + line.itbisRetentionCents, 0),
    isrRetentionCents: lines.reduce((acc, line) => acc + line.isrRetentionCents, 0),
  };
};

const buildPurchaseVoucherPayload = ({ voucher, tenant, document, eNcf, sequence }) => {
  const onCredit = voucher.paymentStatus === "pending";
  const hasTaxedLines = document.lines.some((line) => line.rate !== 0);

  return {
    ECF: {
      Encabezado: {
        Version: "1.0",
        IdDoc: {
          TipoeCF: "41",
          eNCF: eNcf,
          FechaVencimientoSecuencia: dateOnlyToDGII(sequence.expirationDate),
          ...(hasTaxedLines ? { IndicadorMontoGravado: "0" } : {}),
          TipoPago: onCredit ? "2" : "1",
          ...(onCredit
            ? { FechaLimitePago: dateOnlyToDGII(voucher.dueDate || voucher.voucherDate) }
            : {}),
        },
        Emisor: {
          RNCEmisor: digitsOnly(tenant.rnc),
          RazonSocialEmisor: tenant.legalName || tenant.businessName,
          DireccionEmisor: tenant.address || "Direccion no especificada",
          FechaEmision: dateOnlyToDGII(voucher.voucherDate),
        },
        // En el E41 el "comprador" es el proveedor al que se le compra
        Comprador: {
          RNCComprador: digitsOnly(voucher.supplierRnc),
          RazonSocialComprador: String(voucher.supplierName).trim().slice(0, 150),
        },
        Totales: {
          ...formatTotals(sumByRate(document.lines), document.totalCents),
          TotalITBISRetenido: fromCents(document.itbisRetentionCents),
          TotalISRRetencion: fromCents(document.isrRetentionCents),
        },
      },
      DetallesItems: {
        Item: document.lines.map((line, index) => ({
          NumeroLinea: String(index + 1),
          IndicadorFacturacion: line.rate === 0 ? EXEMPT_INDICATOR : ITBIS_INDICATORS[line.rate],
          Retencion: {
            IndicadorAgenteRetencionoPercepcion: "1",
            MontoITBISRetenido: fromCents(line.itbisRetentionCents),
            ...(line.kind === "service" && line.isrRetentionCents > 0
              ? { MontoISRRetenido: fromCents(line.isrRetentionCents) }
              : {}),
          },
          NombreItem: String(line.item.productName || "Producto").slice(0, 80),
          IndicadorBienoServicio: line.kind === "service" ? "2" : "1",
          CantidadItem: line.quantity,
          UnidadMedida: "43",
          PrecioUnitarioItem: line.unitPrice,
          MontoItem: fromCents(line.amountCents),
        })),
      },
      FechaHoraFirma: "",
    },
  };
};

const persistPurchaseVoucherResult = async ({ voucher, usage, result }) => {
  const sequence = await FiscalSequence.findByPk(usage.sequenceId, {
    attributes: ["expirationDate"],
  });

  await voucher.update({
    eNcf: usage.eNcf,
    dgiiQrUrl: result?.qr_url || voucher.dgiiQrUrl,
    securityCode: result?.securityCode || voucher.securityCode,
    signedDate: result?.signedDate || voucher.signedDate,
    sequenceExpirationDate: sequence?.expirationDate || voucher.sequenceExpirationDate,
    electronicInvoiceStatus: getDisplayStatus(usage, result),
    dgiiMessages: (result && extractDgiiMessages(result)) || voucher.dgiiMessages,
  });

  // El gasto queda con el e-NCF del comprobante para el 606
  if (voucher.expenseId) {
    await Expense.update(
      { ncf: usage.eNcf },
      { where: { id: voucher.expenseId, tenantId: voucher.tenantId } }
    );
  }

  return voucher;
};

export const emitPurchaseVoucherECF = async ({ tenantId, userId, voucherId }) => {
  const tenant = await getEmissionTenant(tenantId);

  const voucher = await PurchaseVoucher.findOne({ where: { id: voucherId, tenantId } });

  if (!voucher) throw new FiscalNumberError("Comprobante no encontrado.", 404);

  if (!isValidTaxId(voucher.supplierRnc) || !String(voucher.supplierName || "").trim()) {
    throw new FiscalNumberError(
      "El comprobante de compras requiere el nombre y la cédula (11 dígitos) o RNC del proveedor."
    );
  }

  try {
    // Antes de reservar el número: un documento que no cuadra gastaría un e-NCF
    const document = voucherLinesToDocument(voucher);

    const { usage, result } = await emitFiscalDocument({
      tenantId,
      userId,
      documentType: "purchase_voucher",
      documentId: voucher.id,
      tipoECF: "41",
      buildPayload: ({ eNcf, sequence }) =>
        buildPurchaseVoucherPayload({ voucher, tenant, document, eNcf, sequence }),
    });

    await persistPurchaseVoucherResult({ voucher, usage, result });

    return { voucher, usage, response: result };
  } catch (error) {
    await markDocumentFailure(voucher, error);
    throw error;
  }
};

/*
 * Consulta en MSeller el estado actual de un E41 y lo guarda. "Error" en
 * MSeller significa que no logró entregarlo a la DGII después de reintentar;
 * el motivo viene en dgiiResponse.
 */
export const refreshPurchaseVoucherStatus = async ({ tenantId, voucherId }) => {
  const voucher = await PurchaseVoucher.findOne({ where: { id: voucherId, tenantId } });

  if (!voucher) throw new FiscalNumberError("Comprobante no encontrado.", 404);

  if (!voucher.eNcf) {
    throw new FiscalNumberError("Este comprobante todavía no tiene e-NCF; usa Reintentar.");
  }

  const usage = await getActiveFiscalUsage(tenantId, "purchase_voucher", voucher.id);
  const result = await lookupInMSeller(tenantId, voucher.eNcf);

  if (!result) {
    return {
      voucher,
      status: "No encontrado",
      messages: "El comprobante no aparece en el sistema de envío. Usa Reintentar o contacta a soporte.",
    };
  }

  if (usage && usage.eNcf === voucher.eNcf) {
    await applyMSellerResult(usage, result);
    await persistPurchaseVoucherResult({ voucher, usage, result });
  }

  await voucher.reload();

  return {
    voucher,
    status: result.status ? displayMSellerStatus(result.status) : voucher.electronicInvoiceStatus,
    messages: extractDgiiMessages(result) || voucher.dgiiMessages || "",
  };
};

/*
 * Reenvía un documento cuyo e-NCF quedó reservado sin llegar a MSeller
 * (falla de conexión o envío sin confirmar). Usa el mismo número: el
 * flujo de emisión verifica primero con MSeller que no lo tenga.
 */
const RESENDERS = {
  invoice: (usage) =>
    emitInvoiceECF({ tenantId: usage.tenantId, userId: usage.userId, invoiceId: usage.documentId }),
  pos_sale: (usage) =>
    emitPosSaleECF({ tenantId: usage.tenantId, userId: usage.userId, saleId: usage.documentId }),
  fiscal_note: (usage) =>
    emitFiscalNoteECF({ tenantId: usage.tenantId, userId: usage.userId, noteId: usage.documentId }),
  purchase_voucher: (usage) =>
    emitPurchaseVoucherECF({
      tenantId: usage.tenantId,
      userId: usage.userId,
      voucherId: usage.documentId,
    }),
};

export const resendFiscalUsage = async (usage) => {
  const resend = RESENDERS[usage.documentType];
  if (!resend) return false;

  await resend(usage);
  return true;
};
