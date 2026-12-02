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
          use_fedcm_for_button: true,
          callback: async ({ credential }) => {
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
    return () => {
      cancelled = true;
    };
  }, [clientId, width]);

  if (!clientId) {
    return <p className="text-sm text-slate-600">El inicio de sesión no está configurado en este sitio.</p>;
  }

  return (
    <div className="space-y-2">
      <div ref={containerRef} aria-busy={busy} className={busy ? 'pointer-events-none opacity-60' : undefined} style={{ minHeight: 44 }} />
      {busy && <p className="text-sm text-slate-600" aria-live="polite">Iniciando sesión…</p>}
      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-sm text-rose-700">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
    </div>
  );
};
