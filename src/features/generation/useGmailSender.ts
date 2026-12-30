import { useEffect, useRef, useState } from 'react';
import { getGoogleClientId, GoogleSession, GoogleWindowError, prepareGmailSession } from '../../infra/drive/googleAuth';
import { createGmailSender, GmailSender } from '../../infra/email/gmailClient';

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : 'No se pudo conectar tu cuenta de Gmail.';
}

/**
 * Cuenta de Gmail desde la que se envía cuando la persona elige "Mi cuenta de Gmail".
 * Puede ser distinta de la cuenta con la que inició sesión en la app (p. ej. la institucional).
 */
export function useGmailSender(enabled: boolean, preferredAccount?: string) {
  const clientId = getGoogleClientId();
  const sessionRef = useRef<GoogleSession | null>(null);
  const senderRef = useRef<GmailSender | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Hasta que cargue el script de Google el botón espera: un clic antes no abriría la ventana
  const [ready, setReady] = useState(false);
  // La ventana de Google falló: se ofrece un enlace para conectar en otra pestaña (con la cuenta sugerida, si la hay)
  const [tabRequest, setTabRequest] = useState<{ loginHint?: string } | null>(null);
  const [tabUrl, setTabUrl] = useState<string | null>(null);

  // Cargar el script de Google antes del clic, para que la ventana no la bloquee el navegador
  useEffect(() => {
    if (!enabled || !clientId || sessionRef.current) return;
    let cancelled = false;
    prepareGmailSession(clientId)
      .then((session) => {
        if (cancelled) return;
        sessionRef.current = session;
        senderRef.current = createGmailSender({ getToken: session.getToken, onUnauthorized: session.invalidate });
        setReady(true);
      })
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : 'No se pudo cargar Google.'));
    return () => {
      cancelled = true;
    };
  }, [enabled, clientId]);

  /** Lo que hace la app cuando la persona termina de conectar en la otra pestaña */
  const handleTabResult = async (tabError: Error | null) => {
    const sender = senderRef.current;
    if (tabError || !sender) {
      if (tabError) setError(describeError(tabError));
      return;
    }
    setConnecting(true);
    setError(null);
    try {
      setAccount(await sender.getAccountEmail());
      setTabRequest(null);
    } catch (err) {
      setError(describeError(err));
      // Cada enlace sirve para una sola conexión: preparar uno nuevo
      setTabRequest((request) => request && { ...request });
    } finally {
      setConnecting(false);
    }
  };
  const handleTabResultRef = useRef(handleTabResult);
  handleTabResultRef.current = handleTabResult;

  // El enlace se prepara antes del clic: un enlace normal no lo frenan los bloqueadores de ventanas
  useEffect(() => {
    const session = sessionRef.current;
    if (!tabRequest || !session) return;
    const connection = session.connectInTab((err) => void handleTabResultRef.current(err), tabRequest.loginHint);
    setTabUrl(connection.url);
    return () => {
      connection.cancel();
      setTabUrl(null);
    };
  }, [tabRequest]);

  /** "Conectar": con la cuenta de la sesión si la hay; `chooseAccount` abre la ventana para elegir otra */
  const connect = async (chooseAccount = false) => {
    const session = sessionRef.current;
    const sender = senderRef.current;
    if (!session || !sender) {
      setError('El inicio de sesión de Google todavía se está cargando. Inténtalo en unos segundos.');
      return;
    }
    setConnecting(true);
    setError(null);
    setTabRequest(null);
    try {
      if (preferredAccount && !chooseAccount) await session.connectAs(preferredAccount);
      else await session.signIn();
      setAccount(await sender.getAccountEmail());
    } catch (err) {
      setAccount(null);
      setError(describeError(err));
      if (err instanceof GoogleWindowError) setTabRequest({ loginHint: chooseAccount ? undefined : preferredAccount });
    } finally {
      setConnecting(false);
    }
  };

  /**
   * Renueva el permiso si venció. Llamar dentro de un clic (Enviar, Reanudar): si hace falta,
   * abre la ventana de Google y el navegador solo la permite durante un clic.
   */
  const ensureToken = async (): Promise<void> => {
    if (!sessionRef.current) throw new Error('Conecta tu cuenta de Gmail para enviar.');
    try {
      await sessionRef.current.getToken(account ?? undefined);
      setError(null);
      setTabRequest(null);
    } catch (err) {
      if (err instanceof GoogleWindowError) {
        setError(describeError(err));
        setTabRequest({ loginHint: account ?? undefined });
      }
      throw err;
    }
  };

  return {
    available: Boolean(clientId),
    ready,
    preferredAccount,
    account,
    connecting,
    error,
    /** Enlace para conectar en otra pestaña; solo si falló la ventana de Google */
    tabUrl,
    connect,
    ensureToken,
    sender: senderRef,
  };
}

export type GmailSenderState = ReturnType<typeof useGmailSender>;
