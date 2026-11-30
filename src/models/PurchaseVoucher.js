import { DataTypes } from "sequelize";
import { sequelize } from "../config/database.js";

/*
 * Comprobante de compras (E41): lo emite la empresa cuando le compra a un
 * proveedor que no puede darle comprobante (persona física informal).
 * El proveedor va en la sección Comprador del e-CF y la empresa retiene
 * el ITBIS y el ISR. Cada comprobante crea su gasto para el 606.
 */
export const PurchaseVoucher = sequelize.define(
  "PurchaseVoucher",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    tenantId: { type: DataTypes.INTEGER, allowNull: false },
    expenseId: { type: DataTypes.INTEGER, allowNull: true },
    supplierId: { type: DataTypes.INTEGER, allowNull: true },

    supplierName: { type: DataTypes.STRING(150), allowNull: false },
    supplierRnc: { type: DataTypes.STRING(11), allowNull: false },

    voucherDate: { type: DataTypes.DATEONLY, allowNull: false },
    // pending = a crédito; la DGII pide la fecha límite de pago
    paymentStatus: {
      type: DataTypes.ENUM("paid", "pending"),
      allowNull: false,
      defaultValue: "paid",
    },
    dueDate: { type: DataTypes.DATEONLY, allowNull: true },

    // Líneas ya calculadas: kind good|service, montos y retenciones
    lines: { type: DataTypes.JSON, allowNull: false },

    itbisRetentionRate: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    isrRetentionRate: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },

    subtotal: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    tax: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    total: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    itbisRetention: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    isrRetention: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    // Lo que se le paga al proveedor: total - retenciones
    netPayable: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },

    notes: { type: DataTypes.STRING(255), allowNull: true },

    eNcf: { type: DataTypes.STRING(13), allowNull: true },
    tipoeCF: { type: DataTypes.STRING(2), allowNull: false, defaultValue: "41" },
    electronicInvoiceStatus: { type: DataTypes.STRING(60), allowNull: true },
    dgiiQrUrl: { type: DataTypes.TEXT, allowNull: true },
    securityCode: { type: DataTypes.STRING(30), allowNull: true },
    signedDate: { type: DataTypes.STRING(30), allowNull: true },
    sequenceExpirationDate: { type: DataTypes.DATEONLY, allowNull: true },
    // Mensajes de la DGII de la última respuesta (rechazo, error, observaciones)
    dgiiMessages: { type: DataTypes.TEXT, allowNull: true },

    createdBy: { type: DataTypes.INTEGER, allowNull: true },
  },
  {
    tableName: "PurchaseVouchers",
    indexes: [{ fields: ["tenantId", "voucherDate"], name: "purchase_vouchers_date" }],
  }
);
