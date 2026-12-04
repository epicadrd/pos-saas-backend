import { LEGAL_VERSION } from "../config/legalVersion.js";
import { hasAcceptedLegal, recordLegalAcceptance } from "../utils/legalAcceptance.js";
import { logger } from "../utils/secureLogger.js";

// GET /api/legal/status: si el usuario ya aceptó la versión vigente
export const getLegalStatus = async (req, res) => {
  try {
    return res.json({
      version: LEGAL_VERSION,
      accepted: await hasAcceptedLegal(req.user.id),
    });
  } catch (error) {
    logger.error("LEGAL_STATUS_ERROR", error);
    return res.status(500).json({ message: "No se pudo consultar la aceptación de los términos." });
  }
};

// POST /api/legal/accept { version }
export const acceptLegal = async (req, res) => {
  try {
    if (req.body?.version !== LEGAL_VERSION) {
      return res.status(409).json({
        code: "LEGAL_VERSION_CHANGED",
        message: "Los documentos se actualizaron. Recarga la página para ver la versión vigente.",
        version: LEGAL_VERSION,
      });
    }

    if (!(await hasAcceptedLegal(req.user.id))) {
      await recordLegalAcceptance({ user: req.user, req, source: "login" });
    }

    return res.json({ version: LEGAL_VERSION, accepted: true });
  } catch (error) {
    logger.error("LEGAL_ACCEPT_ERROR", error);
    return res.status(500).json({ message: "No se pudo guardar la aceptación. Intenta de nuevo." });
  }
};
