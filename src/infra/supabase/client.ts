import { createClient, SupabaseClient } from '@supabase/supabase-js';

/**
 * Cliente de Supabase del navegador (cuentas e historial, ADR-012).
 * Usa la clave publicable: lo que cada usuario puede leer o escribir lo deciden las reglas
 * de la base de datos (supabase/migrations), no esta clave.
 */

let client: SupabaseClient | null | undefined;

export function getSupabaseConfig(): { url: string; key: string } | null {
  const url = import.meta.env.VITE_SUPABASE_URL?.trim();
  const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

/** null si la app se desplegó sin Supabase: todo funciona como antes, sin cuentas ni historial */
export function getSupabase(): SupabaseClient | null {
  if (client !== undefined) return client;
  const config = getSupabaseConfig();
  client = config
    ? createClient(config.url, config.key, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      })
    : null;
  return client;
}
