import { describe, it, expect, vi } from 'vitest';
import { bearerToken, createSupabaseServer, dailyLimitPerUser, DEFAULT_DAILY_LIMIT_PER_USER } from '../api/_lib/supabaseServer';

const config = { url: 'https://proyecto.supabase.co/', secretKey: 'sb_secret_x' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('bearerToken', () => {
  it('extrae el token solo del formato "Bearer <token>"', () => {
    expect(bearerToken('Bearer abc.def')).toBe('abc.def');
    expect(bearerToken(['bearer  xyz'])).toBe('xyz');
    for (const bad of [undefined, '', 'abc', 'Bearer', 'Basic abc', 'Bearer a b']) expect(bearerToken(bad)).toBeNull();
  });
});

describe('dailyLimitPerUser', () => {
  it('usa el valor de la variable si es un entero positivo', () => {
    expect(dailyLimitPerUser('150')).toBe(150);
    for (const bad of [undefined, '', '0', '-3', '1.5', 'mucho']) expect(dailyLimitPerUser(bad)).toBe(DEFAULT_DAILY_LIMIT_PER_USER);
  });
});

describe('createSupabaseServer', () => {
  it('verifica el token del usuario contra Auth', async () => {
    const fetchImpl = vi.fn(async () => json(200, { id: 'u1', email: 'a@x.pe' }));
    const server = createSupabaseServer(config, fetchImpl as unknown as typeof fetch);
    expect(await server.getUser('tok')).toEqual({ id: 'u1', email: 'a@x.pe' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://proyecto.supabase.co/auth/v1/user');
    expect(init.headers).toEqual({ apikey: 'sb_secret_x', Authorization: 'Bearer tok' });
  });

  it('un token inválido o una respuesta rara no dan usuario', async () => {
    const responses = [json(401, { msg: 'invalid' }), json(200, { id: 5 }), new Response('no json', { status: 200 })];
    const server = createSupabaseServer(config, (async () => responses.shift()!) as unknown as typeof fetch);
    expect(await server.getUser('a')).toBeNull();
    expect(await server.getUser('b')).toBeNull();
    expect(await server.getUser('c')).toBeNull();
  });

  it('reserva y devuelve cupo con las funciones de la base de datos', async () => {
    const fetchImpl = vi.fn(async (url: string) => (url.endsWith('consume_email_quota') || url.endsWith('email_quota_remaining') ? json(200, 41) : new Response(null, { status: 204 })));
    const server = createSupabaseServer(config, fetchImpl as unknown as typeof fetch);
    expect(await server.consumeQuota('u1', 50)).toBe(41);
    await server.releaseQuota('u1');
    expect(await server.remainingQuota('u1', 50)).toBe(41);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://proyecto.supabase.co/rest/v1/rpc/consume_email_quota');
    expect(JSON.parse(String(init.body))).toEqual({ p_user: 'u1', p_limit: 50 });
    expect(fetchImpl.mock.calls[1][0]).toBe('https://proyecto.supabase.co/rest/v1/rpc/release_email_quota');
  });

  it('falla en voz alta si la base de datos responde con error', async () => {
    const server = createSupabaseServer(config, (async () => json(500, {})) as unknown as typeof fetch);
    await expect(server.consumeQuota('u1', 5)).rejects.toThrow();
    await expect(server.releaseQuota('u1')).rejects.toThrow();
  });
});
