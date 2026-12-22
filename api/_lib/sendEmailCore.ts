import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { createRateLimiter, INLINE_IMAGE_CID, isAllowedOrigin, rateLimits, validateEmailRequest } from './emailGuard.js';
import { bearerToken, createSupabaseServer, SupabaseServer, SupabaseServerConfig } from './supabaseServer.js';

const DEFAULT_SENDER = 'Equipo de capacitación';
const checkRate = createRateLimiter(rateLimits(process.env.EMAIL_DAILY_LIMIT_PER_IP));

export interface SendEmailInput {
  method?: string;
  origin?: string;
  host?: string;
  ip: string;
  /** Cabecera Authorization: "Bearer <token de sesión de Supabase>" */
  authorization?: string | string[];
  body: unknown;
  env: {
    user?: string;
    pass?: string;
    allowedOrigins?: string;
    production: boolean;
    /** Sin URL o sin clave secreta el servicio responde 503 */
    supabase?: Partial<SupabaseServerConfig>;
    /** Correos por usuario y día con el Gmail de la app */
    dailyLimitPerUser: number;
  };
}

export interface SendEmailOutput {
  status: number;
  headers?: Record<string, string>;
  json: Record<string, unknown>;
}

export interface SendEmailDeps {
  supabase?: (config: SupabaseServerConfig) => SupabaseServer;
}

/** Lógica común de la función de Vercel y del servidor de desarrollo de Vite. */
export async function processSendEmail(input: SendEmailInput, deps: SendEmailDeps = {}): Promise<SendEmailOutput> {
  if (input.method !== 'POST') {
    return { status: 405, headers: { Allow: 'POST' }, json: { ok: false, error: 'Método no permitido. Use POST.' } };
  }

  if (!isAllowedOrigin(input.origin, input.host, { allowed: input.env.allowedOrigins, production: input.env.production })) {
    return { status: 403, json: { ok: false, error: 'Origen no permitido.' } };
  }

  const rate = checkRate(input.ip);
  if (!rate.ok) {
    return {
      status: 429,
      headers: { 'Retry-After': String(rate.retryAfterSec) },
      json: { ok: false, error: `Demasiados envíos seguidos. Intenta de nuevo en ${rate.retryAfterSec} s.` },
    };
  }

  const { user, pass } = input.env;
  const supabaseUrl = input.env.supabase?.url?.trim();
  const supabaseKey = input.env.supabase?.secretKey?.trim();
  if (!user || !pass || !supabaseUrl || !supabaseKey) {
    console.error('send-email: faltan GMAIL_USER, GMAIL_APP_PASSWORD, VITE_SUPABASE_URL o SUPABASE_SECRET_KEY');
    return { status: 503, json: { ok: false, error: 'El servicio de correo no está configurado.' } };
  }

  // La cuenta es opcional (ADR-012): con sesión el cupo es por usuario; sin sesión, por conexión
  // (hash de la IP, guardado en la base para que valga en todas las instancias de la función).
  const supabase = (deps.supabase ?? createSupabaseServer)({ url: supabaseUrl, secretKey: supabaseKey });
  const token = bearerToken(input.authorization);
  let quota: { consume: () => Promise<number>; remaining: () => Promise<number>; release: () => Promise<void> };
  const limit = input.env.dailyLimitPerUser;
  if (token) {
    let accountId: string;
    try {
      const account = await supabase.getUser(token);
      if (!account) return { status: 401, json: { ok: false, error: 'Tu sesión venció. Vuelve a iniciar sesión.' } };
      accountId = account.id;
    } catch (error) {
      console.error('send-email: no se pudo verificar la sesión', error);
      return { status: 503, json: { ok: false, error: 'No se pudo verificar tu sesión. Intenta de nuevo en unos minutos.' } };
    }
    quota = {
      consume: () => supabase.consumeQuota(accountId, limit),
      remaining: () => supabase.remainingQuota(accountId, limit),
      release: () => supabase.releaseQuota(accountId),
    };
  } else {
    const key = anonymousKey(input.ip);
    quota = {
      consume: () => supabase.consumeQuotaAnon(key, limit),
      remaining: () => supabase.remainingQuotaAnon(key, limit),
      release: () => supabase.releaseQuotaAnon(key),
    };
  }

  // Consulta del cupo: la pantalla de envío muestra cuántos quedan antes de enviar
  const action = (input.body as { action?: unknown } | null)?.action;
  if (action === 'quota') {
    try {
      const remaining = await quota.remaining();
      return { status: 200, json: { ok: true, limit: input.env.dailyLimitPerUser, remainingQuota: remaining } };
    } catch (error) {
      console.error('send-email: no se pudo leer el cupo', error);
      return { status: 503, json: { ok: false, error: 'No se pudo leer tu cupo de envíos.' } };
    }
  }

  const parsed = validateEmailRequest(input.body, DEFAULT_SENDER);
  if (!parsed.ok) return { status: 400, json: { ok: false, error: parsed.error } };
  const { to, subject, html, senderName, attachment, inlineImage } = parsed.value;

  let remainingQuota: number;
  try {
    remainingQuota = await quota.consume();
  } catch (error) {
    console.error('send-email: no se pudo reservar el cupo', error);
    return { status: 503, json: { ok: false, error: 'No se pudo comprobar tu cupo de envíos. Intenta de nuevo en unos minutos.' } };
  }
  if (remainingQuota < 0) {
    return {
      status: 429,
      json: {
        ok: false,
        remainingQuota: 0,
        limit: input.env.dailyLimitPerUser,
        error: `Llegaste al límite de ${input.env.dailyLimitPerUser} correos por día. Continúa mañana.`,
      },
    };
  }

  try {
    const transporter = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
    const attachments = [
      ...(attachment ? [{ filename: attachment.filename, content: attachment.content, contentType: 'application/pdf' }] : []),
      // Con cid, nodemailer la incrusta (multipart/related) y el HTML la muestra en el mensaje
      ...(inlineImage
        ? [{ filename: inlineImage.filename, content: inlineImage.content, contentType: inlineImage.contentType, cid: INLINE_IMAGE_CID }]
        : []),
    ];
    const info = await transporter.sendMail({
      from: { name: senderName, address: user },
      to,
      subject,
      html,
      attachments: attachments.length > 0 ? attachments : undefined,
    });
    return { status: 200, json: { ok: true, messageId: info.messageId, remainingQuota, limit: input.env.dailyLimitPerUser } };
  } catch (error) {
    // El detalle queda en los logs; al navegador solo va un mensaje genérico
    console.error('send-email: error de Gmail', error);
    // El correo no salió: devolver el cupo reservado
    await quota.release().catch((err) => console.error('send-email: no se pudo devolver el cupo', err));
    return { status: 502, json: { ok: false, error: 'Gmail no aceptó el correo. Intenta de nuevo en unos minutos.' } };
  }
}

/** Clave del cupo sin cuenta: hash de la IP, para no guardar la IP en claro */
export function anonymousKey(ip: string): string {
  return 'ip:' + createHash('sha256').update(ip).digest('hex').slice(0, 32);
}
