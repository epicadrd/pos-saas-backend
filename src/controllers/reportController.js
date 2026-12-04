import { Op, fn, col, literal } from "sequelize";
import {
  Invoice,
  Receipt,
  Expense,
  Product,
  InvoiceItem,
  Supplier,
  PosSale,
  FiscalNote,
  Tenant,
} from "../models/index.js";
import {
  sumInvoicesInDop,
  sumReceiptsInDop,
  sumInvoiceDopAttr,
  sumInvoiceItemDopAttr,
  roundMoney,
} from "../utils/currencyAmounts.js";

const money = (value) => Number(value || 0);

const getDateRange = (from, to) => {
  const start = from ? new Date(`${from}T00:00:00`) : new Date();
  const end = to ? new Date(`${to}T23:59:59`) : new Date();

  if (!from) {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
  }

  if (!to) {
    end.setHours(23, 59, 59, 999);
  }

  return { start, end };
};

export const getReportsOverview = async (req, res) => {
  try {
    const tenantId = req.user.tenantId;
    const { from, to } = req.query;

    const { start, end } = getDateRange(from, to);

    const activeInvoiceStatuses = ["issued", "partial", "paid"];

    const [
      totalSales,
      totalCollected,
      totalExpenses,
      accountsReceivable,
      paidExpenses,
      pendingExpenses,
      invoicesCount,
      receiptsCount,
      expensesCount,
      salesByDay,
      expensesByCategory,
      expensesBySupplier,
      recentInvoices,
      recentExpenses,
      lowStockProducts,
      topProducts,
    ] = await Promise.all([
      sumInvoicesInDop(Invoice, "total", {
        where: {
          tenantId,
          status: { [Op.in]: activeInvoiceStatuses },
          createdAt: { [Op.between]: [start, end] },
        },
      }),

      sumReceiptsInDop(Receipt, {
        where: {
          tenantId,
          status: "paid",
          createdAt: { [Op.between]: [start, end] },
        },
      }),

      Expense.sum("total", {
        where: {
          tenantId,
          status: { [Op.ne]: "cancelled" },
          expenseDate: {
            [Op.between]: [
              start.toISOString().slice(0, 10),
              end.toISOString().slice(0, 10),
            ],
          },
        },
      }),

      sumInvoicesInDop(Invoice, "balance", {
        where: {
          tenantId,
          status: { [Op.in]: ["issued", "partial"] },
          balance: { [Op.gt]: 0 },
        },
      }),

      Expense.sum("total", {
        where: {
          tenantId,
          status: "paid",
          expenseDate: {
            [Op.between]: [
              start.toISOString().slice(0, 10),
              end.toISOString().slice(0, 10),
            ],
          },
        },
      }),

      Expense.sum("total", {
        where: {
          tenantId,
          status: "pending",
        },
      }),

      Invoice.count({
        where: {
          tenantId,
          status: { [Op.in]: activeInvoiceStatuses },
          createdAt: { [Op.between]: [start, end] },
        },
      }),

      Receipt.count({
        where: {
          tenantId,
          status: "paid",
          createdAt: { [Op.between]: [start, end] },
        },
      }),

      Expense.count({
        where: {
          tenantId,
          status: { [Op.ne]: "cancelled" },
          expenseDate: {
            [Op.between]: [
              start.toISOString().slice(0, 10),
              end.toISOString().slice(0, 10),
            ],
          },
        },
      }),

      Invoice.findAll({
        where: {
          tenantId,
          status: { [Op.in]: activeInvoiceStatuses },
          createdAt: { [Op.between]: [start, end] },
        },
        attributes: [
          [fn("DATE", col("createdAt")), "date"],
          [sumInvoiceDopAttr("total"), "total"],
        ],
        group: [literal("DATE(createdAt)")],
        order: [[literal("DATE(createdAt)"), "ASC"]],
        raw: true,
      }),

      Expense.findAll({
        where: {
          tenantId,
          status: { [Op.ne]: "cancelled" },
          expenseDate: {
            [Op.between]: [
              start.toISOString().slice(0, 10),
              end.toISOString().slice(0, 10),
            ],
          },
        },
        attributes: ["category", [fn("SUM", col("total")), "total"]],
        group: ["category"],
        order: [[literal("total"), "DESC"]],
        raw: true,
      }),

      Expense.findAll({
        where: {
          tenantId,
          status: { [Op.ne]: "cancelled" },
          supplierId: { [Op.ne]: null },
          expenseDate: {
            [Op.between]: [
              start.toISOString().slice(0, 10),
              end.toISOString().slice(0, 10),
            ],
          },
        },
        include: [
          {
            model: Supplier,
            as: "supplier",
            where: { tenantId },
            attributes: [],
            required: false,
          }
        ],
        attributes: [
          "supplierId",
          [col("supplier.name"), "supplierName"],
          [fn("SUM", col("Expense.total")), "total"],
        ],
        group: ["Expense.supplierId", "supplier.id", "supplier.name"],
        order: [[literal("total"), "DESC"]],
        raw: true,
      }),

      Invoice.findAll({
        where: {
          tenantId,
          status: { [Op.in]: activeInvoiceStatuses },
          createdAt: { [Op.between]: [start, end] },
        },
        order: [["createdAt", "DESC"]],
        limit: 8,
        attributes: [
          "id",
          "invoiceNumber",
          "customerName",
          "total",
          "balance",
          "status",
          "currency",
          "exchangeRate",
          "createdAt",
        ],
      }),

      Expense.findAll({
        where: {
          tenantId,
          status: { [Op.ne]: "cancelled" },
          expenseDate: {
            [Op.between]: [
              start.toISOString().slice(0, 10),
              end.toISOString().slice(0, 10),
            ],
          },
        },
        order: [["expenseDate", "DESC"]],
        limit: 8,
        attributes: [
          "id",
          "expenseNumber",
          "category",
          "description",
          "supplierName",
          "total",
          "status",
          "expenseDate",
        ],
      }),

      Product.findAll({
        where: {
          tenantId,
          isActive: true,
          productType: "product",
          trackStock: true,
          stock: { [Op.lte]: col("minStock") },
        },
        order: [
          ["stock", "ASC"],
          ["name", "ASC"],
        ],
        limit: 8,
        attributes: ["id", "name", "sku", "stock", "minStock"],
      }),

      InvoiceItem.findAll({
        where: {
          tenantId,
        },
        include: [
          {
            model: Invoice,
            required: true,
            attributes: [],
            where: {
              tenantId,
              status: { [Op.in]: activeInvoiceStatuses },
              createdAt: { [Op.between]: [start, end] },
            },
          },
        ],
        attributes: [
          "productName",
          [fn("SUM", col("quantity")), "quantity"],
          [sumInvoiceItemDopAttr("total"), "total"],
        ],
        group: ["productName"],
        order: [[literal("total"), "DESC"]],
        limit: 8,
        raw: true,
      }),
    ]);

    const cleanSales = money(totalSales);
    const cleanCollected = money(totalCollected);
    const cleanExpenses = money(totalExpenses);

    return res.json({
      range: {
        from: start.toISOString().slice(0, 10),
        to: end.toISOString().slice(0, 10),
      },

      summary: {
        totalSales: cleanSales,
        totalCollected: cleanCollected,
        totalExpenses: cleanExpenses,
        netProfit: cleanCollected - cleanExpenses,
        accountsReceivable: money(accountsReceivable),
        paidExpenses: money(paidExpenses),
        pendingExpenses: money(pendingExpenses),
        invoicesCount,
        receiptsCount,
        expensesCount,
      },

      charts: {
        salesByDay: salesByDay.map((item) => ({
          date: item.date,
          total: money(item.total),
        })),

        expensesByCategory: expensesByCategory.map((item) => ({
          category: item.category || "Sin categoría",
          total: money(item.total),
        })),

        expensesBySupplier: expensesBySupplier.map((item) => ({
          supplierId: item.supplierId,
          supplierName: item.supplierName || "Sin proveedor",
          total: money(item.total),
        })),

        topProducts: topProducts.map((item) => ({
          productName: item.productName,
          quantity: Number(item.quantity || 0),
          total: money(item.total),
        })),
      },

      tables: {
        recentInvoices,
        recentExpenses,
        lowStockProducts,
      },
    });
  } catch (error) {
    console.log("REPORTS OVERVIEW ERROR:", error);

    return res.status(500).json({
      message: "Error cargando reportes",
    });
  }
};

/* ------------------------------------------------------------------ */
/* Reporte de ventas (para el contador)                                */
/* ------------------------------------------------------------------ */

// Tipo de factura de Aventra → tipo de e-CF
const INVOICE_TYPE_CODES = {
  consumer_final: "32",
  credit_fiscal: "31",
  special_regime: "44",
  government: "45",
};

const MAX_SALES_ROWS = 20000;

/*
 * Formas de pago agrupadas como las pide el 607:
 * cash = efectivo; bank = cheque, transferencia o depósito; card = tarjeta
 * (incluye link de pago); credit = lo que falta por cobrar; other = otras.
 * En caja, "mixed" es un pago combinado sin desglose.
 */
const PAYMENT_FORM_OF = {
  cash: "cash",
  transfer: "bank",
  deposit: "bank",
  check: "bank",
  card: "card",
  payment_link: "card",
  other: "other",
  mixed: "mixed",
};

const paymentFormOf = (method) => PAYMENT_FORM_OF[method] || "unspecified";

// Reparte el total en pesos según los montos (en la moneda del documento)
const toDopBreakdown = (parts, totalDop, currency, exchangeRate) => {
  const entries = Object.entries(parts).filter(([, value]) => value > 0.004);
  const result = {};
  let assigned = 0;

  entries.forEach(([key, value], index) => {
    const dop =
      index === entries.length - 1
        ? roundMoney(totalDop - assigned)
        : toDop(value, currency, exchangeRate);
    result[key] = roundMoney((result[key] || 0) + dop);
    assigned = roundMoney(assigned + dop);
  });

  return result;
};

/*
 * Lo cobrado de una factura por forma de pago: primero sus recibos; lo
 * cobrado sin recibo va con el método de la factura y lo pendiente es
 * venta a crédito.
 */
const invoicePayments = (invoice, receipts = []) => {
  const total = Number(invoice.total) || 0;
  const parts = {};
  let fromReceipts = 0;

  for (const receipt of receipts) {
    const amount = Math.min(Number(receipt.amount) || 0, Math.max(0, total - fromReceipts));
    if (amount <= 0) continue;
    const form = paymentFormOf(receipt.paymentMethod);
    parts[form] = (parts[form] || 0) + amount;
    fromReceipts += amount;
  }

  const paid = Math.min(total, Math.max(Number(invoice.amountPaid) || 0, fromReceipts));
  const paidWithoutReceipt = paid - fromReceipts;

  if (paidWithoutReceipt > 0.004) {
    const form = paymentFormOf(invoice.paymentMethod);
    parts[form] = (parts[form] || 0) + paidWithoutReceipt;
  }

  if (total - paid > 0.004) parts.credit = (parts.credit || 0) + (total - paid);

  return parts;
};
const isDateOnly = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));

// Día completo en hora de República Dominicana (UTC-4, sin horario de verano)
const drDayRange = (from, to) => ({
  start: new Date(`${from}T00:00:00-04:00`),
  end: new Date(`${to}T23:59:59.999-04:00`),
});

const drDateOf = (value) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santo_Domingo" }).format(new Date(value));

const toDop = (amount, currency, exchangeRate) =>
  roundMoney(
    Number(amount || 0) * (currency === "USD" && Number(exchangeRate) > 0 ? Number(exchangeRate) : 1)
  );

/*
 * Todas las ventas del período en una lista: facturas, ventas de caja y
 * notas de crédito/débito, cada una con su tipo de comprobante y sus
 * montos en pesos. Las anuladas van marcadas y no suman.
 */
export const getSalesReport = async (req, res) => {
  try {
    const tenantId = req.user.tenantId;
    const from = isDateOnly(req.query.from) ? req.query.from : null;
    const to = isDateOnly(req.query.to) ? req.query.to : null;

    if (!from || !to || from > to) {
      return res.status(400).json({ message: "Indica un rango de fechas válido." });
    }

    const { start, end } = drDayRange(from, to);

    // En RD solo cuentan las facturas con comprobante fiscal: las que solo
    // tienen número interno (FAC-...) no son ventas fiscales
    const tenant = await Tenant.findByPk(tenantId, { attributes: ["country"] });
    const fiscalOnly = (tenant?.country || "DO") === "DO";

    const [invoices, sales, notes] = await Promise.all([
      Invoice.findAll({
        where: {
          tenantId,
          status: { [Op.ne]: "draft" },
          ...(fiscalOnly ? { eNcf: { [Op.ne]: null } } : {}),
          [Op.or]: [
            { invoiceDate: { [Op.between]: [from, to] } },
            { invoiceDate: null, createdAt: { [Op.between]: [start, end] } },
          ],
        },
        attributes: [
          "id", "invoiceNumber", "invoiceType", "eNcf", "tipoeCF", "customerName",
          "customerRnc", "invoiceDate", "createdAt", "currency", "exchangeRate",
          "subtotal", "tax", "total", "status", "electronicInvoiceStatus",
          "paymentMethod", "amountPaid", "balance",
        ],
        order: [["invoiceDate", "ASC"], ["id", "ASC"]],
        limit: MAX_SALES_ROWS,
        raw: true,
      }),
      PosSale.findAll({
        where: { tenantId, createdAt: { [Op.between]: [start, end] } },
        attributes: [
          "id", "saleNumber", "receiptType", "eNcf", "tipoeCF", "customerName", "customerRnc",
          "createdAt", "subtotal", "discountTotal", "taxTotal", "total", "status",
          "electronicInvoiceStatus", "paymentMethod",
        ],
        order: [["createdAt", "ASC"], ["id", "ASC"]],
        limit: MAX_SALES_ROWS,
        raw: true,
      }),
      // Solo las notas que tienen comprobante; las fallidas no existen ante la DGII
      FiscalNote.findAll({
        where: { tenantId, eNcf: { [Op.ne]: null }, noteDate: { [Op.between]: [from, to] } },
        attributes: [
          "id", "noteType", "eNcf", "tipoeCF", "referenceENcf", "customerName", "customerRnc",
          "noteDate", "currency", "exchangeRate", "subtotal", "tax", "total",
          "electronicInvoiceStatus",
        ],
        order: [["noteDate", "ASC"], ["id", "ASC"]],
        limit: MAX_SALES_ROWS,
        raw: true,
      }),
    ]);

    const invoiceIds = invoices.map((invoice) => invoice.id);
    const receipts = invoiceIds.length
      ? await Receipt.findAll({
          where: { tenantId, status: "paid", invoiceId: { [Op.in]: invoiceIds } },
          attributes: ["invoiceId", "paymentMethod", "amount"],
          order: [["id", "ASC"]],
          raw: true,
        })
      : [];

    const receiptsByInvoice = new Map();
    for (const receipt of receipts) {
      if (!receiptsByInvoice.has(receipt.invoiceId)) receiptsByInvoice.set(receipt.invoiceId, []);
      receiptsByInvoice.get(receipt.invoiceId).push(receipt);
    }

    const rows = [];

    for (const invoice of invoices) {
      const rate = [invoice.currency, invoice.exchangeRate];
      const cancelled = invoice.status === "cancelled";
      const totalDop = toDop(invoice.total, ...rate);
      rows.push({
        source: "invoice",
        id: invoice.id,
        date: invoice.invoiceDate || drDateOf(invoice.createdAt),
        number: invoice.eNcf || invoice.invoiceNumber,
        eNcf: invoice.eNcf || null,
        internalNumber: invoice.invoiceNumber,
        type: invoice.tipoeCF || INVOICE_TYPE_CODES[invoice.invoiceType] || "32",
        customerName: invoice.customerName || "",
        customerRnc: invoice.customerRnc || "",
        currency: invoice.currency || "DOP",
        exchangeRate: Number(invoice.exchangeRate) || null,
        subtotal: toDop(invoice.subtotal, ...rate),
        tax: toDop(invoice.tax, ...rate),
        total: toDop(invoice.total, ...rate),
        originalTotal: roundMoney(invoice.total),
        status: invoice.status,
        cancelled,
        ecfStatus: invoice.electronicInvoiceStatus || null,
        paymentMethod: invoice.paymentMethod || null,
        payments: cancelled
          ? {}
          : toDopBreakdown(
              invoicePayments(invoice, receiptsByInvoice.get(invoice.id)),
              totalDop,
              ...rate
            ),
      });
    }

    for (const sale of sales) {
      const tax = roundMoney(sale.taxTotal);
      const total = roundMoney(sale.total);
      rows.push({
        source: "pos",
        id: sale.id,
        date: drDateOf(sale.createdAt),
        number: sale.eNcf || sale.saleNumber,
        eNcf: sale.eNcf || null,
        internalNumber: sale.saleNumber,
        type: sale.tipoeCF || (sale.receiptType === "credit_fiscal" ? "31" : "32"),
        customerName: sale.customerName || "",
        customerRnc: sale.customerRnc || "",
        currency: "DOP",
        exchangeRate: null,
        subtotal: roundMoney(total - tax),
        tax,
        total,
        originalTotal: total,
        status: sale.status,
        cancelled: sale.status === "cancelled",
        ecfStatus: sale.electronicInvoiceStatus || null,
        paymentMethod: sale.paymentMethod || null,
        payments:
          sale.status === "cancelled" ? {} : { [paymentFormOf(sale.paymentMethod)]: total },
      });
    }

    for (const note of notes) {
      const rejected = /^(rechazado|anulado)/i.test(String(note.electronicInvoiceStatus || ""));
      // La nota de crédito resta de las ventas; la de débito suma
      const sign = note.noteType === "credit" ? -1 : 1;
      const rate = [note.currency, note.exchangeRate];
      rows.push({
        source: "note",
        id: note.id,
        date: note.noteDate,
        number: note.eNcf,
        eNcf: note.eNcf,
        internalNumber: null,
        reference: note.referenceENcf,
        type: note.tipoeCF || (note.noteType === "credit" ? "34" : "33"),
        customerName: note.customerName || "",
        customerRnc: note.customerRnc || "",
        currency: note.currency || "DOP",
        exchangeRate: Number(note.exchangeRate) || null,
        subtotal: sign * toDop(note.subtotal, ...rate),
        tax: sign * toDop(note.tax, ...rate),
        total: sign * toDop(note.total, ...rate),
        originalTotal: sign * roundMoney(note.total),
        status: rejected ? "cancelled" : "issued",
        cancelled: rejected,
        ecfStatus: note.electronicInvoiceStatus || null,
        paymentMethod: null,
        payments: {},
      });
    }

    rows.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));

    return res.json({
      from,
      to,
      rows,
      truncated: [invoices, sales, notes].some((list) => list.length >= MAX_SALES_ROWS),
    });
  } catch (error) {
    console.log("SALES REPORT ERROR:", error);
    return res.status(500).json({ message: "Error generando el reporte de ventas" });
  }
};
