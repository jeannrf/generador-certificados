/**
 * Reglas de seguridad de /api/send-email, separadas del handler para probarlas sin Gmail.
 * La carpeta empieza con "_" para que Vercel no la publique como ruta.
 */

export const LIMITS = {
  subject: 200,
  html: 100_000,
  senderName: 80,
  filename: 150,
  /** Bytes del PDF ya decodificado; el cuerpo de una función de Vercel no puede pasar de 4.5 MB */
  attachmentBytes: 3 * 1024 * 1024,
  /** Bytes de la imagen incrustada; el navegador la reduce antes de enviarla */
  inlineImageBytes: 1024 * 1024,
};

/** Identificador fijo de la imagen incrustada: el HTML la muestra con src="cid:imagen@uniautomate" */
export const INLINE_IMAGE_CID = 'imagen@uniautomate';

/** El tipo se deduce de los primeros bytes, no de lo que diga el navegador */
function detectImageType(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  return null;
}

const IMAGE_EXTENSION = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' } as const;

export const DEFAULT_DAILY_LIMIT_PER_IP = 600;

/**
 * Envíos permitidos por IP. El cliente espera 1.5 s entre correos (~40 por minuto).
 * `dailyLimit` viene de EMAIL_DAILY_LIMIT_PER_IP; si falta o no es un entero positivo se usa el valor por defecto.
 */
export function rateLimits(dailyLimit?: string) {
  const parsed = Number(dailyLimit?.trim());
  const dailyMax = Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_DAILY_LIMIT_PER_IP;
  return [
    { windowMs: 60_000, max: 60 },
    { windowMs: 24 * 60 * 60_000, max: dailyMax },
  ];
}

export const RATE_LIMITS = rateLimits();

const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Solo la propia app puede pedir envíos: el Origin debe coincidir con el host que atiende la petición
 * (producción y previews), estar en ALLOWED_ORIGINS o ser localhost fuera de producción.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  options: { allowed?: string; production?: boolean } = {}
): boolean {
  if (!origin) return false;
  const originHost = hostOf(origin);
  if (!originHost) return false;
  if (host && originHost === host.toLowerCase()) return true;
  const allowed = (options.allowed ?? '')
    .split(',')
    .map((o) => hostOf(o.trim()))
    .filter(Boolean);
  if (allowed.includes(originHost)) return true;
  if (!options.production && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(originHost)) return true;
  return false;
}

export interface ValidEmailRequest {
  to: string;
  subject: string;
  html: string;
  senderName: string;
  attachment?: { filename: string; content: Buffer };
  inlineImage?: { filename: string; content: Buffer; contentType: 'image/png' | 'image/jpeg' | 'image/gif' };
}

export type ValidationResult = { ok: true; value: ValidEmailRequest } | { ok: false; error: string };

export function validateEmailRequest(body: unknown, defaultSender: string): ValidationResult {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const to = typeof b.to === 'string' ? b.to.trim() : '';
  const subject = typeof b.subject === 'string' ? b.subject : '';
  const htmlRaw = typeof b.html === 'string' ? b.html : b.htmlBody;
  const html = typeof htmlRaw === 'string' ? htmlRaw : '';

  // Un solo destinatario: sin comas ni punto y coma no se puede convertir en un envío masivo
  if (!to || to.length > 254 || !EMAIL_RE.test(to)) {
    return { ok: false, error: 'El destinatario debe ser una sola dirección de correo válida.' };
  }
  if (!subject.trim() || subject.length > LIMITS.subject || /[\r\n]/.test(subject)) {
    return { ok: false, error: `El asunto es obligatorio, de una línea y hasta ${LIMITS.subject} caracteres.` };
  }
  if (!html.trim() || html.length > LIMITS.html) {
    return { ok: false, error: 'El mensaje está vacío o es demasiado largo.' };
  }

  const senderName =
    (typeof b.senderName === 'string' ? b.senderName : '')
      .replace(/[<>"'\r\n]/g, '')
      .trim()
      .slice(0, LIMITS.senderName) || defaultSender;

  let attachment: ValidEmailRequest['attachment'];
  if (b.attachment !== undefined && b.attachment !== null) {
    const a = b.attachment as Record<string, unknown>;
    const filename = typeof a.filename === 'string' ? a.filename.replace(/[\r\n/\\]/g, '').trim() : '';
    const base64 = typeof a.base64 === 'string' ? a.base64 : '';
    if (!filename || filename.length > LIMITS.filename || !/\.pdf$/i.test(filename)) {
      return { ok: false, error: 'El adjunto debe ser un archivo .pdf.' };
    }
    // Comprobar el tamaño antes de decodificar: 4 caracteres base64 son 3 bytes
    if (!base64 || (base64.length * 3) / 4 > LIMITS.attachmentBytes + 3) {
      return { ok: false, error: 'El adjunto supera los 3 MB.' };
    }
    const content = Buffer.from(base64, 'base64');
    if (content.subarray(0, 5).toString('latin1') !== '%PDF-') {
      return { ok: false, error: 'El adjunto no es un PDF válido.' };
    }
    attachment = { filename, content };
  }

  let inlineImage: ValidEmailRequest['inlineImage'];
  if (b.inlineImage !== undefined && b.inlineImage !== null) {
    const img = b.inlineImage as Record<string, unknown>;
    const base64 = typeof img.base64 === 'string' ? img.base64 : '';
    if (!base64 || (base64.length * 3) / 4 > LIMITS.inlineImageBytes + 3) {
      return { ok: false, error: 'La imagen supera 1 MB.' };
    }
    const content = Buffer.from(base64, 'base64');
    const contentType = detectImageType(content);
    if (!contentType) return { ok: false, error: 'La imagen debe ser PNG, JPG o GIF.' };
    // Vercel corta los cuerpos de más de 4.5 MB: PDF e imagen juntos deben caber
    if (attachment && attachment.content.length + content.length > LIMITS.attachmentBytes) {
      return { ok: false, error: 'El certificado y la imagen juntos superan los 3 MB.' };
    }
    const base = (typeof img.filename === 'string' ? img.filename : '')
      .replace(/[\r\n/\\"]/g, '')
      .replace(/\.[^.]*$/, '')
      .trim()
      .slice(0, 100);
    inlineImage = { filename: `${base || 'imagen'}.${IMAGE_EXTENSION[contentType]}`, content, contentType };
  }

  return { ok: true, value: { to, subject, html, senderName, attachment, inlineImage } };
}

/**
 * Límite por IP en memoria. En Vercel cada instancia lleva su propia cuenta, así que es un freno
 * de mejor esfuerzo contra abusos, no un contador global exacto.
 */
export function createRateLimiter(limits = RATE_LIMITS) {
  const hits = new Map<string, number[]>();
  const longest = Math.max(...limits.map((l) => l.windowMs));

  return function check(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
    const recent = (hits.get(key) ?? []).filter((t) => now - t < longest);
    for (const { windowMs, max } of limits) {
      const inWindow = recent.filter((t) => now - t < windowMs);
      if (inWindow.length >= max) {
        hits.set(key, recent);
        return { ok: false, retryAfterSec: Math.ceil((inWindow[0] + windowMs - now) / 1000) };
      }
    }
    recent.push(now);
    hits.set(key, recent);
    // Evitar que el mapa crezca sin límite con IPs que ya no envían
    if (hits.size > 5000) {
      for (const [k, times] of hits) {
        if (!times.some((t) => now - t < longest)) hits.delete(k);
      }
    }
    return { ok: true };
  };
}

export function clientIp(headers: Record<string, string | string[] | undefined>): string {
  const forwarded = headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  const realIp = headers['x-real-ip'];
  return first || (Array.isArray(realIp) ? realIp[0] : realIp) || 'unknown';
}
