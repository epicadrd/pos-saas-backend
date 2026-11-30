import express from "express";
import {
  createPurchaseVoucher,
  getPurchaseVoucherStatus,
  getPurchaseVouchers,
  retryPurchaseVoucher,
} from "../controllers/purchaseVoucherController.js";
import { protect, requireRole } from "../middlewares/authMiddleware.js";
import { requireActiveSubscription } from "../middlewares/subscriptionMiddleware.js";

// Comprobantes de compras (E41): mismo acceso que Gastos
const router = express.Router();
const access = [protect, requireActiveSubscription, requireRole("master", "admin")];

router.get("/", ...access, getPurchaseVouchers);
router.post("/", ...access, createPurchaseVoucher);
router.post("/:id/emit", ...access, retryPurchaseVoucher);
router.post("/:id/status", ...access, getPurchaseVoucherStatus);

export default router;
