/**
 * Acceso a Supabase desde la función de correo (sin SDK: fetch directo, fácil de probar).
 * - Verifica el token de sesión que manda el navegador.
 * - Lleva el cupo diario de correos por usuario con funciones de la base de datos que solo puede
 *   llamar la clave secreta (supabase/migrations).
 */

export const DEFAULT_DAILY_LIMIT_PER_USER = 600;

export interface SupabaseServerConfig {
  url: string;
  /** Clave secreta (sb_secret_…): solo en variables de entorno del servidor */
  secretKey: string;
}

export interface AuthUser {
  id: string;
  email?: string;
}

/** Tope diario por usuario. Viene de EMAIL_DAILY_LIMIT_PER_USER; si no es un entero positivo se usa el valor por defecto. */
export function dailyLimitPerUser(value?: string): number {
  const parsed = Number(value?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_DAILY_LIMIT_PER_USER;
}

/** "Bearer <token>" → token, o null */
export function bearerToken(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(\S+)$/i.exec(value?.trim() ?? '');
  return match ? match[1] : null;
}

export function createSupabaseServer(config: SupabaseServerConfig, fetchImpl: typeof fetch = fetch) {
  const base = config.url.replace(/\/+$/, '');

  async function rpc(name: string, args: Record<string, unknown>): Promise<Response> {
    return fetchImpl(`${base}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { apikey: config.secretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
  }

  return {
    /** Usuario dueño del token, o null si el token no es válido o venció */
    async getUser(accessToken: string): Promise<AuthUser | null> {
      const response = await fetchImpl(`${base}/auth/v1/user`, {
        headers: { apikey: config.secretKey, Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) return null;
      const body = (await response.json().catch(() => null)) as { id?: unknown; email?: unknown } | null;
      return typeof body?.id === 'string' ? { id: body.id, email: typeof body.email === 'string' ? body.email : undefined } : null;
    },

    /** Reserva un envío. Devuelve cuántos quedan hoy, o -1 si ya no hay cupo. */
    async consumeQuota(userId: string, limit: number): Promise<number> {
      const response = await rpc('consume_email_quota', { p_user: userId, p_limit: limit });
      if (!response.ok) throw new Error(`consume_email_quota respondió ${response.status}`);
      return Number(await response.json());
    },

    /** Cuántos envíos le quedan hoy, sin reservar ninguno */
    async remainingQuota(userId: string, limit: number): Promise<number> {
      const response = await rpc('email_quota_remaining', { p_user: userId, p_limit: limit });
      if (!response.ok) throw new Error(`email_quota_remaining respondió ${response.status}`);
      return Number(await response.json());
    },

    /** Devuelve un envío reservado que Gmail no aceptó */
    async releaseQuota(userId: string): Promise<void> {
      const response = await rpc('release_email_quota', { p_user: userId });
      if (!response.ok) throw new Error(`release_email_quota respondió ${response.status}`);
    },

    /** Igual que consumeQuota, para quien envía sin cuenta (clave = hash de su IP) */
    async consumeQuotaAnon(key: string, limit: number): Promise<number> {
      const response = await rpc('consume_email_quota_anon', { p_key: key, p_limit: limit });
      if (!response.ok) throw new Error(`consume_email_quota_anon respondió ${response.status}`);
      return Number(await response.json());
    },

    async remainingQuotaAnon(key: string, limit: number): Promise<number> {
      const response = await rpc('email_quota_remaining_anon', { p_key: key, p_limit: limit });
      if (!response.ok) throw new Error(`email_quota_remaining_anon respondió ${response.status}`);
      return Number(await response.json());
    },

    async releaseQuotaAnon(key: string): Promise<void> {
      const response = await rpc('release_email_quota_anon', { p_key: key });
      if (!response.ok) throw new Error(`release_email_quota_anon respondió ${response.status}`);
    },
  };
}

export type SupabaseServer = ReturnType<typeof createSupabaseServer>;
