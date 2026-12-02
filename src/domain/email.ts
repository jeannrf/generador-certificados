import {
  EmailInlineImage,
  EmailCampaign,
  EmailCampaignSummary,
  EmailConfig,
  EmailDeliveryRecord,
  Recipient,
} from './types';
import { replaceTokens } from './normalization';

/**
 * Escapa caracteres HTML para evitar inyecciones al interpolar variables en el correo
 */
export function escapeHtml(unsafe: string): string {
  return unsafe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Interpola variables como {nombre}, {correo} o cualquier columna de extra {curso}
 * en el texto de asunto o cuerpo de correo.
 */
export function interpolateEmailVariables(
  templateText: string,
  recipient: Recipient,
  options: { escapeForHtml?: boolean } = {}
): string {
  // {nombre} y {correo} tienen prioridad sobre una columna con el mismo encabezado
  const values = new Map<string, string>([
    ['nombre', recipient.name || ''],
    ['correo', recipient.email || ''],
  ]);
  for (const [key, value] of Object.entries(recipient.extra ?? {})) {
    const lower = key.toLowerCase();
    if (!values.has(lower)) values.set(lower, String(value ?? ''));
  }

  return replaceTokens(templateText, (key) => {
    const value = values.get(key.toLowerCase());
    if (value === undefined) return undefined;
    return options.escapeForHtml ? escapeHtml(value) : value;
  });
}

/**
 * Convierte texto normal a HTML de correo electrónico automáticamente.
 * Si el usuario ya usó etiquetas HTML (como <p>, <br>, <strong>), las respeta intactas.
 * Si escribió texto plano con saltos de línea, los transforma en párrafos y espaciados limpios.
 */
export function ensureHtmlEmailBody(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '<p></p>';

  // Si contiene etiquetas HTML conocidas, se respeta tal cual
  const hasHtml = /<\/?(p|div|br|strong|b|em|i|ul|ol|li|span|h[1-6]|table|a)\b/i.test(trimmed);
  if (hasHtml) {
    return trimmed;
  }

  // Convertir saltos dobles en párrafos y saltos simples en <br/>
  const paragraphs = trimmed
    .split(/\n\s*\n/)
    .map(
      (p) =>
        `<p style="margin: 0 0 12px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b;">${p.replace(/\n/g, '<br/>')}</p>`
    )
    .join('');

  return paragraphs;
}

/** Identificador con el que el HTML del correo apunta a la imagen incrustada */
export const INLINE_IMAGE_CID = 'imagen@uniautomate';
/** Ancho máximo con el que se muestra la imagen en el correo */
export const INLINE_IMAGE_DISPLAY_WIDTH = 600;

/**
 * Agrega la imagen arriba o debajo del cuerpo del correo. `src` es `cid:...` al enviar
 * y un data URL en la vista previa.
 */
export function withInlineImage(
  html: string,
  image: Pick<EmailInlineImage, 'width' | 'position'>,
  src: string
): string {
  const width = Math.min(Math.max(1, Math.round(image.width)), INLINE_IMAGE_DISPLAY_WIDTH);
  const margin = image.position === 'top' ? '0 0 16px 0' : '16px 0 0 0';
  const img = `<div style="margin: ${margin};"><img src="${escapeHtml(src)}" alt="" width="${width}" style="display: block; width: 100%; max-width: ${width}px; height: auto; border: 0;" /></div>`;
  return image.position === 'top' ? img + html : html + img;
}

/**
 * Valida la configuración del correo antes de enviarlo
 */
export function validateEmailConfig(config: Partial<EmailConfig>): {
  isValid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (!config.subject || !config.subject.trim()) {
    errors.push('El asunto del correo no puede estar vacío.');
  }

  return {
    isValid: errors.length === 0,
    errors,
  };
}

/**
 * Genera el contenido CSV del reporte de entregas para auditoría
 */
export function buildDeliveryReportCsv(records: EmailDeliveryRecord[]): string {
  // Un texto que empieza con = + - @ se ejecutaría como fórmula al abrir el reporte en Excel
  const cell = (text: string) => {
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const headers = ['ID', 'Nombre', 'Correo', 'Estado', 'Error', 'Fecha y Hora'];
  const rows = records.map((rec) => [
    rec.recipientId,
    cell(rec.name),
    cell(rec.email),
    rec.status,
    cell(rec.errorMessage || ''),
    rec.sentAt || '',
  ]);

  return '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

/**
 * Lista el estado de cada persona del envío; quien aún no tiene registro queda como pendiente.
 */
export function getCampaignRecords(campaign: EmailCampaign): EmailDeliveryRecord[] {
  return campaign.recipients.map(
    (rec) =>
      campaign.records[rec.id] || {
        recipientId: rec.id,
        name: rec.name || rec.email || '',
        email: rec.email || '',
        status: 'pending',
      }
  );
}

/**
 * Cuenta enviados, fallidos, sin confirmar y pendientes de un envío.
 * 'sending' fuera de un envío en curso significa que la página se cerró a mitad de esa petición.
 */
export function summarizeCampaign(campaign: EmailCampaign): EmailCampaignSummary {
  const summary: EmailCampaignSummary = {
    total: campaign.recipients.length,
    sent: 0,
    failed: 0,
    unconfirmed: 0,
    pending: 0,
  };
  for (const rec of getCampaignRecords(campaign)) {
    if (rec.status === 'sent') summary.sent++;
    else if (rec.status === 'error') summary.failed++;
    else if (rec.status === 'sending') summary.unconfirmed++;
    else summary.pending++;
  }
  return summary;
}

/**
 * Personas a las que todavía no se les confirmó el envío (fallidas, sin confirmar o pendientes).
 */
export function getUnsentRecipients(campaign: EmailCampaign): Recipient[] {
  return campaign.recipients.filter((rec) => campaign.records[rec.id]?.status !== 'sent');
}

/** Límite diario de envío de Gmail para cuentas de Google Workspace (ventana móvil de 24 h) */
export const DAILY_SEND_LIMIT = 2000;
/** Límites aproximados de Gmail por día (los fija Google y pueden cambiar) */
export const GMAIL_PERSONAL_DAILY_LIMIT = 500;
export const GMAIL_WORKSPACE_DAILY_LIMIT = 2000;

/** Gmail personal (@gmail.com) ~500 al día; una cuenta de Google Workspace (dominio propio) ~2000 */
export function gmailDailyLimit(accountEmail: string): number {
  const domain = accountEmail.trim().toLowerCase().split('@')[1] ?? '';
  return domain === 'gmail.com' || domain === 'googlemail.com' ? GMAIL_PERSONAL_DAILY_LIMIT : GMAIL_WORKSPACE_DAILY_LIMIT;
}
export const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface DailyQuotaSummary {
  limit: number;
  sent: number;
  remaining: number;
  /** Momento en que se libera el siguiente cupo (el envío más antiguo cumple 24 h) */
  nextReleaseAt?: number;
}

/**
 * Calcula el cupo diario a partir de las marcas de tiempo de los correos enviados con éxito.
 */
export function summarizeDailyQuota(
  sentTimestamps: number[],
  now: number = Date.now(),
  limit: number = DAILY_SEND_LIMIT
): DailyQuotaSummary {
  const inWindow = sentTimestamps.filter((t) => now - t < DAILY_WINDOW_MS);
  const oldest = inWindow.length > 0 ? Math.min(...inWindow) : undefined;
  return {
    limit,
    sent: inWindow.length,
    remaining: Math.max(0, limit - inWindow.length),
    nextReleaseAt: oldest !== undefined ? oldest + DAILY_WINDOW_MS : undefined,
  };
}
