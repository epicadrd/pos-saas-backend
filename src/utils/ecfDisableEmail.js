import { User } from "../models/index.js";
import { sendBrevoEmail } from "./brevoEmail.js";
import { logger } from "./secureLogger.js";
import { ECF_DISABLE_NOTICE } from "../config/ecfDisableNotice.js";

/*
 * Al apagar la facturación electrónica se avisa por correo a quien la
 * apagó, a los usuarios Master y al correo de la empresa. El correo deja
 * constancia de que se le recomendó mantenerla activa y de lo que aceptó.
 */

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);

const formatDrDateTime = (date) =>
  new Intl.DateTimeFormat("es-DO", {
    timeZone: "America/Santo_Domingo",
    dateStyle: "long",
    timeStyle: "short",
  }).format(date);

const recipientsFor = async (tenant, user) => {
  const masters = await User.findAll({
    where: { tenantId: tenant.id, role: "master", isActive: true },
    attributes: ["email"],
    raw: true,
  });

  const emails = [user?.email, tenant.email, ...masters.map((master) => master.email)]
    .map((email) => String(email || "").trim().toLowerCase())
    .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));

  return [...new Set(emails)];
};

const buildHtml = ({ tenant, user, when, ipAddress }) => {
  const settingsUrl = `${process.env.APP_URL || "https://app.aventrard.com"}/dashboard`;

  return `
  <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;color:#1e293b;">
    <div style="border-left:4px solid #d97706;background:#fffbeb;padding:16px 18px;border-radius:0 12px 12px 0;">
      <h2 style="margin:0 0 6px;color:#92400e;font-size:20px;">Se desactivó la facturación electrónica</h2>
      <p style="margin:0;color:#78350f;">Empresa: <strong>${escapeHtml(tenant.businessName)}</strong>${
        tenant.rnc ? ` · RNC ${escapeHtml(tenant.rnc)}` : ""
      }</p>
    </div>

    <p style="margin-top:20px;">
      Te escribimos para dejar constancia de que la facturación electrónica (e-CF) de tu empresa
      fue <strong>desactivada</strong> en Aventra.
    </p>

    <table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0 18px;">
      <tr><td style="padding:6px 0;color:#64748b;width:150px;">Desactivada por</td><td style="padding:6px 0;"><strong>${escapeHtml(user?.name || "")}</strong> (${escapeHtml(user?.email || "")})</td></tr>
      <tr><td style="padding:6px 0;color:#64748b;">Fecha y hora</td><td style="padding:6px 0;">${escapeHtml(when)}</td></tr>
      ${ipAddress ? `<tr><td style="padding:6px 0;color:#64748b;">Dirección IP</td><td style="padding:6px 0;">${escapeHtml(ipAddress)}</td></tr>` : ""}
    </table>

    <h3 style="font-size:16px;margin:0 0 6px;">Qué significa</h3>
    <p style="margin:0 0 12px;">
      Mientras esté desactivada, las facturas que emitas <strong>no se enviarán a la DGII</strong> como
      comprobantes fiscales electrónicos. Si tu empresa está autorizada como emisor electrónico,
      la DGII exige que tus ventas tengan su e-CF.
    </p>

    <h3 style="font-size:16px;margin:0 0 6px;">Nuestra recomendación</h3>
    <p style="margin:0 0 12px;">
      Te recomendamos <strong>mantener la facturación electrónica activa en todo momento</strong>.
      Si la desactivaste por error, vuelve a activarla desde la configuración de tu empresa.
    </p>
    <a href="${settingsUrl}" style="display:inline-block;background:#0f766e;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:bold;">
      Ir a Aventra
    </a>

    <h3 style="font-size:16px;margin:24px 0 6px;">Aviso aceptado</h3>
    <p style="margin:0 0 8px;color:#475569;font-size:13px;">
      Para desactivarla, el usuario aceptó el siguiente aviso (versión ${escapeHtml(ECF_DISABLE_NOTICE.version)}):
    </p>
    <blockquote style="margin:0;padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;color:#334155;font-size:13px;">
      ${escapeHtml(ECF_DISABLE_NOTICE.message)}
    </blockquote>

    <p style="margin-top:20px;color:#64748b;font-size:12px;">
      Mantener la facturación electrónica activa es responsabilidad de tu empresa, como se indica en los
      Términos y condiciones de Aventra. Usar el sistema para emitir ventas sin el comprobante que exige la
      ley puede llevar a la suspensión de la cuenta según la Política de uso aceptable.
      Si no reconoces este cambio, cambia tu contraseña y escríbenos de inmediato a <a href="mailto:soporte@aventrard.com" style="color:#0f766e;">soporte@aventrard.com</a>.
    </p>
  </div>`;
};

export const sendEcfDisabledEmail = async ({ tenant, user, ipAddress }) => {
  try {
    const recipients = await recipientsFor(tenant, user);
    if (!recipients.length) return;

    const html = buildHtml({ tenant, user, when: formatDrDateTime(new Date()), ipAddress });
    const subject = `Aviso: se desactivó la facturación electrónica de ${tenant.businessName}`;

    for (const to of recipients) {
      await sendBrevoEmail({ to, subject, html });
    }

    logger.info("ECF_DISABLED_EMAIL_SENT", { tenantId: tenant.id, recipients: recipients.length });
  } catch (error) {
    // El correo no debe impedir el cambio; queda en el log para revisarlo
    logger.error("ECF_DISABLED_EMAIL_ERROR", error);
  }
};
