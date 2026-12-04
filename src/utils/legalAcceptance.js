import { LegalAcceptance } from "../models/index.js";
import { LEGAL_VERSION } from "../config/legalVersion.js";
import { getClientIp } from "./secureLogger.js";

export const hasAcceptedLegal = async (userId) =>
  Boolean(
    await LegalAcceptance.findOne({
      where: { userId, version: LEGAL_VERSION },
      attributes: ["id"],
    })
  );

export const recordLegalAcceptance = async ({ user, req, source, transaction }) =>
  LegalAcceptance.create(
    {
      tenantId: user.tenantId,
      userId: user.id,
      userEmail: user.email || null,
      version: LEGAL_VERSION,
      source,
      ipAddress: getClientIp(req) || null,
      userAgent: String(req.headers["user-agent"] || "").slice(0, 500) || null,
    },
    transaction ? { transaction } : undefined
  );
