import express from "express";
import { protect } from "../middlewares/authMiddleware.js";
import { acceptLegal, getLegalStatus } from "../controllers/legalController.js";

const router = express.Router();

router.get("/status", protect, getLegalStatus);
router.post("/accept", protect, acceptLegal);

export default router;
