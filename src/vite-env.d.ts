/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** OAuth Client ID de Google Cloud para guardar certificados en Drive (opcional) */
  readonly VITE_GOOGLE_CLIENT_ID?: string;
  /** Proyecto de Supabase para cuentas e historial (opcional: sin él la app funciona sin cuentas) */
  readonly VITE_SUPABASE_URL?: string;
  /** Clave publicable de Supabase (pública por diseño) */
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
