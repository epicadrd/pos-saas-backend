/*
 * Detecta cuándo la DGII está intermitente a partir de las respuestas de
 * los envíos y consultas (ECONNRESET, timeouts, 503). El panel lo usa para
 * avisar a los clientes que no rehagan comprobantes: se reenvían solos.
 */

const CONNECTION_ERROR = /ECONNRESET|ETIMEDOUT|socket hang up|ECONNREFUSED|EAI_AGAIN|\b50[234]\b|Service Unavailable/i;
// Sin errores nuevos en este tiempo, se considera normalizado
const INCIDENT_WINDOW_MS = 45 * 60 * 1000;
// Un comprobante viejo atascado no mantiene el aviso encendido
const RECENT_DOCUMENT_MS = 24 * 60 * 60 * 1000;

// Un corte aislado no enciende el aviso: hacen falta varios seguidos
const SIGNAL_WINDOW_MS = 15 * 60 * 1000;
const SIGNALS_TO_CONFIRM = 3;

let signals = [];
let incidentSince = null;
let lastSeenAt = null;

export const markDgiiIncident = () => {
  const now = Date.now();

  signals = signals.filter((time) => now - time < SIGNAL_WINDOW_MS);
  signals.push(now);

  if (signals.length < SIGNALS_TO_CONFIRM) return;

  if (!lastSeenAt || now - lastSeenAt > INCIDENT_WINDOW_MS) incidentSince = signals[0];
  lastSeenAt = now;
};

export const isConnectionErrorText = (text) => CONNECTION_ERROR.test(String(text || ""));

// Revisa la última respuesta de la DGII de un comprobante en "Error"
export const noteDgiiResult = (usage, result) => {
  if (!/^error$/i.test(String(result?.status || "").trim())) return;

  const startedAt = new Date(usage?.sentAt || usage?.reservedAt || Date.now()).getTime();
  if (Date.now() - startedAt > RECENT_DOCUMENT_MS) return;

  const responses = Array.isArray(result?.dgiiResponse) ? result.dgiiResponse : [];
  const last = responses[responses.length - 1];

  if (isConnectionErrorText(typeof last === "string" ? last : JSON.stringify(last || ""))) {
    markDgiiIncident();
  }
};

export const getDgiiHealth = () => {
  const degraded = Boolean(lastSeenAt && Date.now() - lastSeenAt < INCIDENT_WINDOW_MS);

  return {
    degraded,
    since: degraded && incidentSince ? new Date(incidentSince).toISOString() : null,
    lastSeenAt: lastSeenAt ? new Date(lastSeenAt).toISOString() : null,
  };
};
