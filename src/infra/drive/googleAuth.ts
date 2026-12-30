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
/** Página a la que Google vuelve al conectar en una pestaña. Debe estar autorizada en Google Cloud (docs/12) */
export const GOOGLE_CALLBACK_PATH = '/google-callback.html';
/** Mismo nombre que en public/google-callback.html */
const TAB_CHANNEL = 'uniautomate-google-auth';
const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
/** Se renueva el token si le quedan menos de 2 minutos */
const TOKEN_MARGIN_MS = 2 * 60 * 1000;

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
  scope?: string;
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

/** La ventana de Google no llegó a abrirse o se cerró: se puede ofrecer conectar en una pestaña. */
export class GoogleWindowError extends DriveAuthError {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleWindowError';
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

export interface TabConnection {
  url: string;
  /** Deja de esperar la respuesta de la pestaña */
  cancel: () => void;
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
  /**
   * Respaldo si el navegador bloquea la ventana: un enlace normal para abrir Google en otra pestaña.
   * `onResult` recibe null si se conectó (el token ya queda en la sesión) o el error.
   */
  connectInTab: (onResult: (error: Error | null) => void, loginHint?: string) => TabConnection;
  /** Fuerza pedir un token nuevo (tras un 401) */
  invalidate: () => void;
}

/** Se mantiene el nombre para el código de Drive */
export type DriveSession = GoogleSession;

/** Dirección de Google para dar el permiso en una pestaña normal (flujo de token, sin servidor) */
export function buildGoogleAuthUrl(args: {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  loginHint?: string;
}): string {
  const params = new URLSearchParams({
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    response_type: 'token',
    scope: args.scopes.join(' '),
    state: args.state,
    prompt: 'select_account',
  });
  if (args.loginHint) params.set('login_hint', args.loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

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

  /** Valida la respuesta de Google (ventana o pestaña) y guarda el token; lanza si no sirve */
  const acceptResponse = (response: TokenResponse, hasScopes: boolean): string => {
    if (response.error || !response.access_token) {
      throw new DriveAuthError(response.error_description || 'Google no concedió el acceso.');
    }
    if (!hasScopes) throw new DriveAuthError(options.deniedMessage);
    token = {
      value: response.access_token,
      expiresAt: Date.now() + Number(response.expires_in ?? 3600) * 1000,
    };
    return token.value;
  };

  const client = oauth2.initTokenClient({
    client_id: clientId,
    scope: options.scopes.join(' '),
    callback: (response) => {
      const current = pending;
      pending = null;
      if (!current) return;
      try {
        current.resolve(acceptResponse(response, oauth2.hasGrantedAllScopes(response, ...options.scopes)));
      } catch (err) {
        current.reject(err as Error);
      }
    },
    error_callback: (error) => {
      const current = pending;
      pending = null;
      console.warn('[Google OAuth] error_callback', error);
      if (error.type === 'popup_closed') {
        current?.reject(new GoogleWindowError('La ventana de Google se cerró antes de terminar.'));
      } else if (error.type === 'popup_failed_to_open') {
        current?.reject(new GoogleWindowError('Tu navegador o una extensión no dejó abrir la ventana de Google.'));
      } else {
        current?.reject(
          new DriveAuthError(`Google no pudo completar el acceso${error.message ? `: ${error.message}` : ''}. Vuelve a intentarlo.`)
        );
      }
    },
  });

  const requestToken = (overrides?: { prompt?: string; login_hint?: string }) =>
    new Promise<string>((resolve, reject) => {
      pending?.reject(new DriveAuthError('Se inició otra solicitud de acceso.'));
      pending = { resolve, reject };
      try {
        client.requestAccessToken(overrides);
      } catch (err) {
        // Algunas extensiones reemplazan window.open y el script de Google falla sin llamar a error_callback
        console.warn('[Google OAuth] requestAccessToken', err);
        pending = null;
        reject(new GoogleWindowError('Tu navegador o una extensión no dejó abrir la ventana de Google.'));
      }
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
    connectInTab: (onResult, loginHint) => {
      const state = crypto.randomUUID();
      const channel = new BroadcastChannel(TAB_CHANNEL);
      channel.onmessage = ({ data }) => {
        // Solo vale la respuesta al enlace que creó esta misma pestaña
        if (data?.type !== 'response' || data.state !== state) return;
        const response = (data.response ?? {}) as TokenResponse;
        channel.postMessage({ type: 'received', state });
        const granted = response.scope?.split(' ') ?? [];
        try {
          acceptResponse(response, options.scopes.every((scope) => granted.includes(scope)));
        } catch (err) {
          onResult(err as Error);
          return;
        }
        channel.close();
        onResult(null);
      };
      return {
        url: buildGoogleAuthUrl({
          clientId,
          redirectUri: `${window.location.origin}${GOOGLE_CALLBACK_PATH}`,
          scopes: options.scopes,
          state,
          loginHint,
        }),
        cancel: () => channel.close(),
      };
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
