import { Page, Route } from '@playwright/test';

/**
 * Supabase simulado para los E2E (cuentas e historial). playwright.config.ts levanta la app con
 * VITE_SUPABASE_URL=https://e2e.supabase.co, así que todo lo que va a ese dominio se responde aquí.
 */

export const SUPABASE_URL = 'https://e2e.supabase.co';
const STORAGE_KEY = 'sb-e2e-auth-token';
export const E2E_USER = { id: '00000000-0000-4000-8000-000000000001', email: 'organizador@uni.pe' };

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** Sesión guardada como la guarda supabase-js: al cargar la página ya hay alguien conectado */
export async function signIn(page: Page) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const accessToken = `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url({
    sub: E2E_USER.id,
    email: E2E_USER.email,
    role: 'authenticated',
    aud: 'authenticated',
    exp,
  })}.firma`;
  const session = {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: exp,
    refresh_token: 'refresh-e2e',
    user: {
      id: E2E_USER.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: E2E_USER.email,
      app_metadata: { provider: 'google' },
      user_metadata: { full_name: 'Organizadora UNI' },
      created_at: '2026-11-01T00:00:00Z',
    },
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [STORAGE_KEY, JSON.stringify(session)] as const
  );
  return { accessToken };
}

export interface SupabaseCalls {
  batches: Record<string, unknown>[];
  batchUpdates: Record<string, unknown>[];
  rows: Record<string, unknown>[];
  uploads: string[];
}

/** Responde las llamadas de la app a Supabase y las registra para comprobarlas */
export async function mockSupabase(page: Page, options: { summaries?: unknown[]; rows?: unknown[] } = {}) {
  const calls: SupabaseCalls = { batches: [], batchUpdates: [], rows: [], uploads: [] };
  let nextBatch = 1;

  await page.route(`${SUPABASE_URL}/**`, async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*' } });

    if (url.pathname === '/rest/v1/batches' && method === 'POST') {
      const body = request.postDataJSON();
      calls.batches.push(body);
      const id = `batch-${nextBatch++}`;
      return json(201, { id });
    }
    if (url.pathname === '/rest/v1/batches' && method === 'PATCH') {
      calls.batchUpdates.push(request.postDataJSON());
      return route.fulfill({ status: 204 });
    }
    if (url.pathname === '/rest/v1/batch_rows' && method === 'POST') {
      const body = request.postDataJSON();
      calls.rows.push(...(Array.isArray(body) ? body : [body]));
      return route.fulfill({ status: 201 });
    }
    if (url.pathname === '/rest/v1/batch_rows' && method === 'GET') return json(200, options.rows ?? []);
    if (url.pathname === '/rest/v1/batch_summaries') return json(200, options.summaries ?? []);
    if (url.pathname.startsWith('/storage/v1/object/listas/')) {
      calls.uploads.push(decodeURIComponent(url.pathname.replace('/storage/v1/object/listas/', '')));
      return json(200, { Key: url.pathname });
    }
    if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204 });
    return json(404, { message: `Sin simular: ${method} ${url.pathname}` });
  });

  return calls;
}

/** La primera vez la app pregunta desde qué cuenta enviar */
export async function chooseUniautomateSender(page: Page) {
  await page.getByRole('radio', { name: /Desde la cuenta de Uniautomate/ }).check();
}

