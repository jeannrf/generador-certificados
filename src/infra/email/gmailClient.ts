import { DriveAuthError } from '../drive/googleAuth';
import { uint8ArrayToBase64 } from './emailClient';

/**
 * Envío desde el Gmail de la propia persona (permiso gmail.send), directo desde el navegador:
 * el correo sale de su bandeja y usa su propio cupo diario de Gmail.
 */

const SEND_URL = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';

export interface MimeMessageInput {
  from: { name: string; email: string };
  to: string;
  subject: string;
  html: string;
  attachment?: { filename: string; bytes: Uint8Array };
  /** Imagen que el HTML muestra con src="cid:..." */
  inlineImage?: { filename: string; mimeType: string; base64: string; cid: string };
}

const encoder = new TextEncoder();

function base64Utf8(text: string): string {
  return uint8ArrayToBase64(encoder.encode(text));
}

/** Líneas de 76 caracteres, como pide MIME para el contenido en base64 */
function wrap76(base64: string): string {
  return base64.replace(/.{76}/g, '$&\r\n');
}

/** Cabecera con tildes o emojis en formato RFC 2047; el texto ASCII simple va tal cual */
export function encodeHeaderText(text: string): string {
  const clean = text.replace(/[\r\n]+/g, ' ').trim();
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${base64Utf8(clean)}?=`;
}

function formatAddress(name: string, email: string): string {
  const display = name.replace(/["\\<>\r\n]/g, '').trim();
  if (!display) return email;
  const encoded = encodeHeaderText(display);
  // ASCII entre comillas (admite comas y puntos); con tildes, la forma codificada no lleva comillas
  return `${encoded === display ? `"${display}"` : encoded} <${email}>`;
}

function boundary(): string {
  const random = crypto.getRandomValues(new Uint8Array(12));
  return `uniautomate_${Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Mensaje RFC 822 completo: cuerpo HTML, la imagen incrustada si la hay y, si hay, el PDF adjunto */
export function buildMimeMessage(input: MimeMessageInput, makeBoundary: () => string = boundary): string {
  if (/[\r\n,;]/.test(input.to)) throw new Error('El destinatario debe ser una sola dirección.');
  const headers = [
    `From: ${formatAddress(input.from.name, input.from.email)}`,
    `To: ${input.to.trim()}`,
    `Subject: ${encodeHeaderText(input.subject)}`,
    'MIME-Version: 1.0',
  ];
  const htmlPart = [
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(base64Utf8(input.html)),
  ].join('\r\n');

  // Sin adjunto ni imagen basta con el HTML
  if (!input.attachment && !input.inlineImage) {
    return [...headers, htmlPart].join('\r\n');
  }

  const b = makeBoundary();
  // HTML + imagen van juntos en multipart/related: el HTML la referencia con cid:
  let bodyPart = htmlPart;
  if (input.inlineImage) {
    // Un límite no puede empezar como otro: "--rel_X" no se confunde con "--X"
    const rb = `rel_${b}`;
    const image = input.inlineImage;
    if (!/^image\/(png|jpeg|gif)$/.test(image.mimeType)) throw new Error('La imagen debe ser PNG, JPG o GIF.');
    const name = encodeHeaderText(image.filename.replace(/["\r\n/\\]/g, ''));
    bodyPart = [
      `Content-Type: multipart/related; boundary="${rb}"`,
      '',
      `--${rb}`,
      htmlPart,
      `--${rb}`,
      `Content-Type: ${image.mimeType}; name="${name}"`,
      `Content-Disposition: inline; filename="${name}"`,
      `Content-ID: <${image.cid.replace(/[<>\r\n]/g, '')}>`,
      'Content-Transfer-Encoding: base64',
      '',
      wrap76(image.base64),
      `--${rb}--`,
    ].join('\r\n');
  }

  if (!input.attachment) {
    return [...headers, bodyPart, ''].join('\r\n');
  }

  const filename = input.attachment.filename.replace(/["\r\n/\\]/g, '');
  const encodedName = encodeURIComponent(filename);
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${b}"`,
    '',
    `--${b}`,
    bodyPart,
    `--${b}`,
    `Content-Type: application/pdf; name="${encodeHeaderText(filename)}"`,
    `Content-Disposition: attachment; filename="${encodeHeaderText(filename)}"; filename*=UTF-8''${encodedName}`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(uint8ArrayToBase64(input.attachment.bytes)),
    `--${b}--`,
    '',
  ].join('\r\n');
}

/** Traduce la respuesta de Gmail a un mensaje que la persona entienda */
async function describeGmailError(response: Response): Promise<string> {
  let message = '';
  let reason = '';
  try {
    const body = await response.json();
    message = String(body?.error?.message ?? '');
    reason = String(body?.error?.errors?.[0]?.reason ?? '');
  } catch {
    // sin cuerpo JSON
  }
  if (/daily.*limit|sending limit/i.test(message) || reason === 'dailyLimitExceeded') {
    return 'Tu cuenta de Gmail llegó a su límite diario de envíos. Continúa mañana.';
  }
  if (response.status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
    return 'Gmail pidió ir más despacio. Espera un minuto e inténtalo de nuevo.';
  }
  if (response.status === 403) {
    return 'Tu cuenta no permite enviar desde esta app. Si es institucional, puede que tu organización lo bloquee.';
  }
  if (response.status === 400) {
    return 'Gmail rechazó el correo. Revisa la dirección del destinatario.';
  }
  return `Gmail no aceptó el correo (error ${response.status}). Intenta de nuevo en unos minutos.`;
}

export interface GmailSenderOptions {
  getToken: () => Promise<string>;
  /** Tras un 401, para que el próximo token sea nuevo */
  onUnauthorized?: () => void;
  fetchImpl?: typeof fetch;
}

export function createGmailSender(options: GmailSenderOptions) {
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  return {
    /** Dirección de la cuenta conectada */
    async getAccountEmail(): Promise<string> {
      const response = await fetchImpl(USERINFO_URL, {
        headers: { Authorization: `Bearer ${await options.getToken()}` },
      });
      if (response.status === 401) {
        options.onUnauthorized?.();
        throw new DriveAuthError('La sesión de Google expiró. Vuelve a conectar tu cuenta.');
      }
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.email) throw new DriveAuthError('No se pudo leer el correo de tu cuenta de Google.');
      return String(body.email);
    },

    async send(mime: string): Promise<{ ok: true } | { ok: false; error: string }> {
      try {
        const response = await fetchImpl(SEND_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${await options.getToken()}`, 'Content-Type': 'message/rfc822' },
          body: mime,
        });
        if (response.ok) return { ok: true };
        if (response.status === 401) {
          options.onUnauthorized?.();
          return { ok: false, error: 'La sesión de Google expiró. Vuelve a conectar tu cuenta de Gmail.' };
        }
        return { ok: false, error: await describeGmailError(response) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Fallo de red al enviar el correo.' };
      }
    },
  };
}

export type GmailSender = ReturnType<typeof createGmailSender>;
