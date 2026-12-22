import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { getGoogleClientId, loadGoogleIdApi } from '../../infra/drive/googleAuth';
import { useAuth } from './AuthProvider';

/** Nonce aleatorio: a Google va su SHA-256 y a Supabase el original, para que el token no se pueda reutilizar */
async function createNonce(): Promise<{ raw: string; hashed: string }> {
  const raw = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  const hashed = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return { raw, hashed };
}

interface GoogleSignInButtonProps {
  /** Ancho del botón de Google en px (entre 200 y 400) */
  width?: number;
  onSignedIn?: () => void;
}

/**
 * Botón oficial "Iniciar sesión con Google". Lo dibuja Google (no se puede imitar), y la sesión
 * se abre sin salir de la página: no se pierde la lista ni el lote en curso.
 */
export const GoogleSignInButton: React.FC<GoogleSignInButtonProps> = ({ width = 260, onSignedIn }) => {
  const { signInWithGoogleIdToken } = useAuth();
  const containerRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Entre el clic y la respuesta de Google la página no cambia: avisar que se está esperando
  const [waiting, setWaiting] = useState(false);
  const waitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startWaiting = () => {
    setError(null);
    setWaiting(true);
    if (waitTimerRef.current) clearTimeout(waitTimerRef.current);
    // Si la persona cierra la ventana de Google no hay aviso: ocultar el mensaje pasado un rato
    waitTimerRef.current = setTimeout(() => setWaiting(false), 60_000);
  };
  const startWaitingRef = useRef(startWaiting);
  startWaitingRef.current = startWaiting;
  const stopWaiting = () => {
    if (waitTimerRef.current) clearTimeout(waitTimerRef.current);
    waitTimerRef.current = null;
    setWaiting(false);
  };
  const clientId = getGoogleClientId();
  // El botón de Google se inicializa una vez; los callbacks se leen de refs para no quedar desactualizados
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;
  const signInRef = useRef(signInWithGoogleIdToken);
  signInRef.current = signInWithGoogleIdToken;

  useEffect(() => {
    if (!clientId) return;
    let cancelled = false;
    (async () => {
      try {
        const [idApi, nonce] = await Promise.all([loadGoogleIdApi(), createNonce()]);
        if (cancelled || !containerRef.current) return;
        idApi.initialize({
          client_id: clientId,
          nonce: nonce.hashed,
          // Ventana normal de Google (como la de Drive): el diálogo FedCM aparece en la barra del navegador
          // y algunas personas no lo ven, así que parece que el botón no hace nada
          use_fedcm_for_button: false,
          callback: async ({ credential }) => {
            stopWaiting();
            if (!credential) {
              setError('Google no devolvió la cuenta. Intenta de nuevo.');
              return;
            }
            setBusy(true);
            setError(null);
            try {
              await signInRef.current(credential, nonce.raw);
              onSignedInRef.current?.();
            } catch (err) {
              setError(err instanceof Error ? err.message : 'No se pudo iniciar sesión.');
            } finally {
              setBusy(false);
            }
          },
        });
        idApi.renderButton(containerRef.current, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          text: 'signin_with',
          shape: 'rectangular',
          logo_alignment: 'left',
          width,
          locale: 'es-419',
        });
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'No se pudo cargar el inicio de sesión de Google.');
      }
    })();
    // Google dibuja el botón en la página (el clic llega a onClickCapture) o, si muestra la cuenta, dentro
    // de un iframe: entonces la página pierde el foco y el iframe queda activo. Sin click_listener, que
    // copia la función en la URL del iframe.
    const onWindowBlur = () => {
      setTimeout(() => {
        const active = document.activeElement;
        if (active instanceof HTMLIFrameElement && containerRef.current?.contains(active)) startWaitingRef.current();
      }, 0);
    };
    window.addEventListener('blur', onWindowBlur);
    return () => {
      cancelled = true;
      window.removeEventListener('blur', onWindowBlur);
      if (waitTimerRef.current) clearTimeout(waitTimerRef.current);
    };
  }, [clientId, width]);

  if (!clientId) {
    return <p className="text-sm text-slate-600">El inicio de sesión no está configurado en este sitio.</p>;
  }

  return (
    <div className="space-y-2">
      <div ref={containerRef} onClickCapture={startWaiting} aria-busy={busy} className={busy ? 'pointer-events-none opacity-60' : undefined} style={{ minHeight: 44 }} />
      {busy && <p className="text-sm text-slate-600" aria-live="polite">Iniciando sesión…</p>}
      {waiting && !busy && (
        <p className="text-sm text-slate-600" aria-live="polite">
          Esperando a Google… Si no ves su ventana, revisa si el navegador la bloqueó.
        </p>
      )}
      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-sm text-rose-700">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
    </div>
  );
};
