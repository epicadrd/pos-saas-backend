import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import morgan from "morgan";
import helmet from "helmet";
import cookieParser from "cookie-parser";

import billingRoutes from "./routes/billingRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import webhookRoutes from "./routes/webhookRoutes.js";
import productRoutes from "./routes/productRoutes.js";
import invoiceRoutes from "./routes/invoiceRoutes.js";
import quoteRoutes from "./routes/quoteRoutes.js";
import deliveryNoteRoutes from "./routes/deliveryNoteRoutes.js";
import receiptRoutes from "./routes/receiptRoutes.js";
import purchaseOrderRoutes from "./routes/purchaseOrderRoutes.js";
import notificationRoutes from "./routes/notificationRoutes.js";
import customerRoutes from "./routes/customerRoutes.js";
import supplierRoutes from "./routes/supplierRoutes.js";
import userRoutes from "./routes/userRoutes.js";
import activityLogRoutes from "./routes/activityLogRoutes.js";
import dashboardRoutes from "./routes/dashboardRoutes.js";
import accountingRoutes from "./routes/accountingRoutes.js";
import expenseRoutes from "./routes/expenseRoutes.js";
import reportRoutes from "./routes/reportRoutes.js";
import legalRoutes from "./routes/legalRoutes.js";
import accountsReceivableRoutes from "./routes/accountsReceivableRoutes.js";
import accountsPayableRoutes from "./routes/accountsPayableRoutes.js";
import accountSettingsRoutes from "./routes/accountSettingsRoutes.js";

import { sequelize } from "./models/index.js";
import { logger } from "./utils/secureLogger.js";
import { requestIdMiddleware } from "./middlewares/requestIdMiddleware.js";
import { accessLogMiddleware } from "./middlewares/accessLogMiddleware.js";
import { errorHandler, notFoundHandler } from "./middlewares/errorHandler.js";
import inventoryCountRoutes from "./routes/inventoryCountRoutes.js";
import catalogRoutes from "./routes/catalogRoutes.js";
import posRoutes from "./routes/posRoutes.js";

import electronicInvoiceRoutes from "./routes/electronicInvoiceRoutes.js";
import electronicInvoicingRequestRoutes from "./routes/electronicInvoicingRequestRoutes.js";
import fiscalSequenceRoutes from "./routes/fiscalSequenceRoutes.js";
import {
  ensureTenantEntitlementColumns,
} from "./utils/tenantEntitlementsMigration.js";
import { ensureCustomerLinkColumns } from "./utils/customerLinkMigration.js";
import { ensureCustomerEmailsColumn } from "./utils/customerEmailsMigration.js";
import { ensurePosSaleEcfColumns } from "./utils/posSaleEcfMigration.js";
import { ensureEcfTypeColumns, ensureNonExpiringSequences } from "./utils/ecfTypesMigration.js";
import { ensureInvoiceCurrencyColumns } from "./utils/invoiceCurrencyMigration.js";
import { ensureTaxBaseColumns } from "./utils/taxBaseMigration.js";
import { ensureWebhookSecretColumns } from "./utils/receivedDocumentMigration.js";
import { startECFStatusPoller } from "./services/ecfStatusPoller.js";
import fiscalNoteRoutes from "./routes/fiscalNoteRoutes.js";
import purchaseVoucherRoutes from "./routes/purchaseVoucherRoutes.js";
import exchangeRateRoutes from "./routes/exchangeRateRoutes.js";

dotenv.config();

const app = express();

app.set("trust proxy", 1);

const isProduction = process.env.NODE_ENV === "production";

app.use(
  helmet({
    contentSecurityPolicy: isProduction
      ? {
          directives: {
            defaultSrc: ["'self'"],
            baseUri: ["'self'"],
            frameAncestors: ["'none'"],
            objectSrc: ["'none'"],
            scriptSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", "data:", "https:"],
            connectSrc: [
              "'self'",
              process.env.APP_URL,
              process.env.FRONTEND_URL,
              "https://api.aventrard.com",
              "https://app.aventrard.com",
              "https://api.brevo.com",
              "https://api.stripe.com",
            ].filter(Boolean),
            upgradeInsecureRequests: [],
          },
        }
      : false,
    crossOriginResourcePolicy: {
      policy: "cross-origin",
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: {
      policy: "no-referrer",
    },
    frameguard: {
      action: "deny",
    },
    hsts: isProduction
      ? {
          maxAge: 31536000,
          includeSubDomains: true,
          preload: true,
        }
      : false,
  })
);

const allowedOrigins = [
  process.env.APP_URL,
  process.env.FRONTEND_URL,
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]
  .filter(Boolean)
  .flatMap((value) => value.split(","))
  .map((url) => url.trim())
  .filter(Boolean);

logger.info("CORS_ALLOWED_ORIGINS", { allowedOrigins });

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(new Error(`Origen no permitido por CORS: ${origin}`));
    },
    credentials: true,
  })
);

app.use(requestIdMiddleware);
app.use(cookieParser());

/*
  IMPORTANTE:
  Stripe webhook debe ir ANTES de express.json(),
  porque Stripe necesita el raw body para validar la firma.
*/
app.use("/api/webhooks", webhookRoutes);

app.use(express.json({ limit: "8mb" }));
app.use(express.urlencoded({ extended: true, limit: "8mb" }));

app.use(accessLogMiddleware);

if (process.env.NODE_ENV !== "test" && !isProduction) {
  app.use(morgan("dev"));
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    message: "POS SaaS Backend funcionando correctamente",
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/products", productRoutes);
app.use("/api/inventory-counts", inventoryCountRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use(
  "/api/electronic-invoicing",
  electronicInvoicingRequestRoutes
);
app.use("/api/electronic-invoices", electronicInvoiceRoutes);
app.use("/api/fiscal-sequences", fiscalSequenceRoutes);
app.use("/api/fiscal-notes", fiscalNoteRoutes);
app.use("/api/purchase-vouchers", purchaseVoucherRoutes);
app.use("/api/exchange-rates", exchangeRateRoutes);
app.use("/api/quotes", quoteRoutes);
app.use("/api/delivery-notes", deliveryNoteRoutes);
app.use("/api/receipts", receiptRoutes);
app.use("/api/purchase-orders", purchaseOrderRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/suppliers", supplierRoutes);
app.use("/api/users", userRoutes);
app.use("/api/activity-logs", activityLogRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/accounting", accountingRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/legal", legalRoutes);
app.use("/api/accounts-receivable", accountsReceivableRoutes);
app.use("/api/accounts-payable", accountsPayableRoutes);
app.use("/api/account-settings", accountSettingsRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/pos", posRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

const PORT = process.env.PORT || 8080;

const startServer = async () => {
  try {
    await sequelize.authenticate();
    logger.info("DATABASE_CONNECTED");

    await ensureTenantEntitlementColumns(
      sequelize
    );

    logger.info(
      "TENANT_ENTITLEMENTS_READY"
    );

    await ensureCustomerLinkColumns(sequelize);
    logger.info("CUSTOMER_LINKS_READY");

    await ensureCustomerEmailsColumn(sequelize);
    logger.info("CUSTOMER_EMAILS_READY");

    await ensurePosSaleEcfColumns(sequelize);
    logger.info("POS_SALE_ECF_READY");

    await ensureEcfTypeColumns(sequelize);
    await ensureNonExpiringSequences(sequelize);
    logger.info("ECF_TYPES_READY");

    await ensureInvoiceCurrencyColumns(sequelize);
    logger.info("INVOICE_CURRENCY_READY");

    await ensureTaxBaseColumns(sequelize);
    logger.info("TAX_BASE_READY");

    await ensureWebhookSecretColumns(sequelize);
    logger.info("WEBHOOK_SECRET_READY");

    await sequelize.sync();
    logger.info("MODELS_SYNCED");

    app.listen(PORT, () => {
      logger.info("SERVER_RUNNING", { port: PORT });
    });

    startECFStatusPoller();
  } catch (error) {
    logger.error("SERVER_START_ERROR", error);
    process.exit(1);
  }
};

startServer();