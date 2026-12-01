import express from "express";
import {
  emitElectronicInvoice,
  emitPosSaleElectronicInvoice,
  syncElectronicInvoiceStatus,
  getDgiiStatus,
} from "../controllers/electronicInvoiceController.js";

import { protect } from "../middlewares/authMiddleware.js";
import { requireActiveSubscription } from "../middlewares/subscriptionMiddleware.js";

const router = express.Router();

router.get("/dgii-status", protect, getDgiiStatus);

router.post(
  "/invoice/:id/emit",
  protect,
  requireActiveSubscription,
  emitElectronicInvoice
);

router.post(
  "/pos-sale/:id/emit",
  protect,
  requireActiveSubscription,
  emitPosSaleElectronicInvoice
);

router.post(
  "/:id/sync",
  protect,
  requireActiveSubscription,
  syncElectronicInvoiceStatus
);

export default router;