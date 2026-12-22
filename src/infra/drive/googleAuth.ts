/**
 * Acceso a Google desde el navegador con Google Identity Services (GIS).
 * - Modelo de token (oauth2): permisos para Drive (`drive.file`) y para enviar con el Gmail del usuario (`gmail.send`).
 * - Botón "Iniciar sesión con Google" (id): entrega un ID token que Supabase convierte en la sesión de la app.
 */

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** Solo enviar: la app no puede leer ni borrar correos */
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
/** Para saber desde qué dirección se envía (no es un permiso sensible) */
export const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
/** Se renueva el token si le quedan menos de 2 minutos */
const TOKEN_MARGIN_MS = 2 * 60 * 1000;

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
}

interface TokenClient {
  requestAccessToken: (overrides?: { prompt?: string; login_hint?: string }) => void;
}

interface GoogleOAuth2 {
  initTokenClient: (config: {
    client_id: string;
    scope: string;
    callback: (response: TokenResponse) => void;
    error_callback?: (error: { type?: string; message?: string }) => void;
  }) => TokenClient;
  hasGrantedAllScopes: (response: TokenResponse, ...scopes: string[]) => boolean;
}

export interface GoogleIdApi {
  initialize: (config: {
    client_id: string;
    callback: (response: { credential?: string }) => void;
    nonce?: string;
    auto_select?: boolean;
    use_fedcm_for_button?: boolean;
    context?: 'signin' | 'signup' | 'use';
  }) => void;
  renderButton: (
    parent: HTMLElement,
    options: {
      type?: 'standard' | 'icon';
      theme?: 'outline' | 'filled_blue' | 'filled_black';
      size?: 'large' | 'medium' | 'small';
      text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin';
      shape?: 'rectangular' | 'pill' | 'circle' | 'square';
      logo_alignment?: 'left' | 'center';
      width?: number;
      locale?: string;
    }
  ) => void;
  disableAutoSelect: () => void;
}

declare global {
  interface Window {
    google?: { accounts?: { oauth2?: GoogleOAuth2; id?: GoogleIdApi } };
  }
}

export class DriveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export function getGoogleClientId(): string | undefined {
  const id = import.meta.env.VITE_GOOGLE_CLIENT_ID?.trim();
  return id || undefined;
}

let scriptPromise: Promise<NonNullable<Window['google']>> | null = null;

function loadGoogleScript(): Promise<NonNullable<Window['google']>> {
  if (window.google?.accounts) return Promise.resolve(window.google);
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.onload = () => {
        if (window.google?.accounts) resolve(window.google);
        else reject(new DriveAuthError('No se pudo inicializar el inicio de sesión de Google.'));
      };
      script.onerror = () => {
        scriptPromise = null;
        reject(new DriveAuthError('No se pudo cargar el inicio de sesión de Google. Revisa tu conexión.'));
      };
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

async function loadOAuth2(): Promise<GoogleOAuth2> {
  const google = await loadGoogleScript();
  const oauth2 = google.accounts?.oauth2;
  if (!oauth2) throw new DriveAuthError('No se pudo inicializar el inicio de sesión de Google.');
  return oauth2;
}

/** API del botón "Iniciar sesión con Google" */
export async function loadGoogleIdApi(): Promise<GoogleIdApi> {
  const google = await loadGoogleScript();
  const id = google.accounts?.id;
  if (!id) throw new DriveAuthError('No se pudo cargar el inicio de sesión de Google.');
  return id;
}

export interface GoogleSession {
  /**
   * Devuelve un token válido. Si hace falta uno nuevo abre la ventana de Google, por eso la
   * primera llamada debe ocurrir dentro de un clic del usuario (los navegadores bloquean popups).
   * `loginHint`: correo de la cuenta que se quiere usar; Google la preselecciona.
   */
  getToken: (loginHint?: string) => Promise<string>;
  /** Abre siempre la ventana de Google para elegir cuenta (botón "Usar otra cuenta") */
  signIn: () => Promise<string>;
  /**
   * Pide el permiso para una cuenta concreta (la de la sesión de la app): Google no pide elegir cuenta
   * y, si el permiso ya se había dado, la ventana se cierra sola.
   */
  connectAs: (email: string) => Promise<string>;
  /** Fuerza pedir un token nuevo (tras un 401) */
  invalidate: () => void;
}

/** Se mantiene el nombre para el código de Drive */
export type DriveSession = GoogleSession;

interface GoogleSessionOptions {
  scopes: string[];
  /** Mensaje si la persona desmarca el permiso en la ventana de Google */
  deniedMessage: string;
}

/**
 * Prepara una sesión de Google con los permisos indicados. Llamar ANTES del clic que la usa,
 * para que el script de Google ya esté cargado y la ventana se abra sin ser bloqueada.
 */
export async function prepareGoogleSession(clientId: string, options: GoogleSessionOptions): Promise<GoogleSession> {
  const oauth2 = await loadOAuth2();
  let token: { value: string; expiresAt: number } | null = null;
  let pending: { resolve: (value: string) => void; reject: (err: Error) => void } | null = null;

  const client = oauth2.initTokenClient({
    client_id: clientId,
    scope: options.scopes.join(' '),
    callback: (response) => {
      const current = pending;
      pending = null;
      if (!current) return;
      if (response.error || !response.access_token) {
        current.reject(new DriveAuthError(response.error_description || 'Google no concedió el acceso.'));
        return;
      }
      if (!oauth2.hasGrantedAllScopes(response, ...options.scopes)) {
        current.reject(new DriveAuthError(options.deniedMessage));
        return;
      }
      token = {
        value: response.access_token,
        expiresAt: Date.now() + Number(response.expires_in ?? 3600) * 1000,
      };
      current.resolve(token.value);
    },
    error_callback: (error) => {
      const current = pending;
      pending = null;
      console.warn('[Google OAuth] error_callback', error);
      const message =
        error.type === 'popup_closed'
          ? 'Cerraste la ventana de Google antes de terminar.'
          : error.type === 'popup_failed_to_open'
            ? 'El navegador bloqueó la ventana de Google. Permite las ventanas emergentes para este sitio y vuelve a intentarlo.'
            : `Google no pudo completar el acceso${error.message ? `: ${error.message}` : ''}. Vuelve a intentarlo.`;
      current?.reject(new DriveAuthError(message));
    },
  });

  const requestToken = (overrides?: { prompt?: string; login_hint?: string }) =>
    new Promise<string>((resolve, reject) => {
      pending?.reject(new DriveAuthError('Se inició otra solicitud de acceso.'));
      pending = { resolve, reject };
      client.requestAccessToken(overrides);
    });

  return {
    getToken: (loginHint?: string) => {
      if (token && token.expiresAt - Date.now() > TOKEN_MARGIN_MS) return Promise.resolve(token.value);
      return requestToken(loginHint ? { login_hint: loginHint } : undefined);
    },
    signIn: () => {
      token = null;
      return requestToken({ prompt: 'select_account' });
    },
    connectAs: (email: string) => {
      token = null;
      return requestToken({ login_hint: email, prompt: '' });
    },
    invalidate: () => {
      token = null;
    },
  };
}

/** Solo se pide drive.file: la app ve únicamente los archivos que ella misma crea. */
export function prepareDriveSession(clientId: string): Promise<GoogleSession> {
  return prepareGoogleSession(clientId, {
    scopes: [DRIVE_SCOPE],
    deniedMessage: 'Debes permitir que la app cree archivos en tu Google Drive.',
  });
}

/** Permiso para enviar con el Gmail de la persona (y leer su dirección para el remitente). */
export function prepareGmailSession(clientId: string): Promise<GoogleSession> {
  return prepareGoogleSession(clientId, {
    scopes: [GMAIL_SEND_SCOPE, EMAIL_SCOPE],
    deniedMessage: 'Debes permitir que la app envíe correos desde tu cuenta de Gmail.',
  });
}
