import { DataTypes } from "sequelize";
import { sequelize } from "../config/database.js";

// Constancia de que un usuario aceptó los documentos legales vigentes
export const LegalAcceptance = sequelize.define(
  "LegalAcceptance",
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    tenantId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    userId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },
    userEmail: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    version: {
      type: DataTypes.STRING(20),
      allowNull: false,
    },
    // register = casilla al crear la cuenta; login = ventana al entrar
    source: {
      type: DataTypes.STRING(20),
      allowNull: false,
      defaultValue: "login",
    },
    ipAddress: {
      type: DataTypes.STRING(64),
      allowNull: true,
    },
    userAgent: {
      type: DataTypes.STRING(500),
      allowNull: true,
    },
    acceptedAt: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW,
    },
  },
  {
    indexes: [{ fields: ["userId", "version"] }],
  }
);
