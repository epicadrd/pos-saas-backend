import { DataTypes } from "sequelize";
import { sequelize } from "../config/database.js";
import { Tenant } from "./Tenant.js";

export const Invoice = sequelize.define("Invoice", {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },

    tenantId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },

    invoiceNumber: {
      type: DataTypes.STRING,
      allowNull: false,
    },

    invoiceType: {
      type: DataTypes.ENUM("consumer_final", "credit_fiscal", "special_regime", "government"),
      allowNull: false,
      defaultValue: "consumer_final",
    },

    dgiiQrUrl: {
      type: DataTypes.TEXT,
      allowNull: true,
    },

    eNcf: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    tipoeCF: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    electronicInvoiceStatus: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    customerId: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },

    customerName: {
      type: DataTypes.STRING,
      allowNull: false,
    },

    customerRnc: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    customerPhone: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    customerEmail: {
      type: DataTypes.STRING,
      allowNull: true,
    },

    invoiceDate: {
    type: DataTypes.DATEONLY,
    allowNull: true,
  },

  dueDate: {
    type: DataTypes.DATEONLY,
    allowNull: true,
  },

  terms: {
    type: DataTypes.STRING,
    allowNull: true,
  },

  notes: {
    type: DataTypes.TEXT,
    allowNull: true,
  },

  subtotal: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

  tax: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

    // Moneda en que se factura; en USD el e-CF se envía en pesos con la tasa
  currency: {
    type: DataTypes.STRING(3),
    allowNull: false,
    defaultValue: "DOP",
  },

  exchangeRate: {
    type: DataTypes.DECIMAL(12, 4),
    allowNull: true,
    defaultValue: null,
  },

  // Base del ITBIS: 100 (todo el monto) o 10 (18% sobre el 10%, Norma 07-2007)
  taxBasePercent: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 100,
  },

  // Cómo pagó el cliente: cash, card, transfer o payment_link (opcional)
  paymentMethod: {
    type: DataTypes.STRING(20),
    allowNull: true,
    defaultValue: null,
  },

  applyRetentions: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },

  itbisRetention: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

  isrRetention: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

  totalRetentions: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

  // Porcentaje retenido: ITBIS 0, 30 o 100; ISR 0, 3, 10 o 15. Las facturas
  // anteriores guardan 0 y, si tienen retención, eran 100% y 15%
  itbisRetentionRate: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  },

  isrRetentionRate: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  },

  total: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

  amountPaid: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

  balance: {
    type: DataTypes.DECIMAL(12, 2),
    allowNull: false,
    defaultValue: 0,
  },

  status: {
    type: DataTypes.ENUM("draft", "issued", "partial", "paid", "cancelled"),
    allowNull: false,
    defaultValue: "issued",
  },

  sourceType: {
  type: DataTypes.STRING,
  allowNull: true,
},

sourceId: {
  type: DataTypes.INTEGER,
  allowNull: true,
},

stockAlreadyMoved: {
  type: DataTypes.BOOLEAN,
  allowNull: false,
  defaultValue: false,
},

createdBy: {
  type: DataTypes.INTEGER,
  allowNull: true,
},

updatedBy: {
  type: DataTypes.INTEGER,
  allowNull: true,
},
});

Tenant.hasMany(Invoice, { foreignKey: "tenantId" });
Invoice.belongsTo(Tenant, { foreignKey: "tenantId" });