import { useEffect, useMemo, useRef, useState } from 'react';
import { FieldBox, Recipient, TemplateData } from '../../domain/types';
import { FieldContext, usesDriveLink } from '../../domain/fields';
import {
  defaultFolderName,
  DriveBatch,
  driveBatchKey,
  driveDesignKey,
  driveFileUrl,
  driveFolderUrl,
  sameAccount,
  pendingRecipientIds,
} from '../../domain/drive';
import { DriveAuthError, DriveSession, getGoogleClientId, GoogleWindowError, prepareDriveSession } from '../../infra/drive/googleAuth';
import { createDriveClient, DriveClient } from '../../infra/drive/driveClient';
import { clearDriveBatch, loadDriveBatch, saveDriveBatch } from '../../infra/drive/driveBatchStorage';
import { createTaskPool } from '../../shared/taskPool';

const UPLOAD_CONCURRENCY = 3;

export type DriveUploadStatus = 'idle' | 'preparing' | 'uploading' | 'done' | 'needsAuth' | 'error';

interface UseDriveUploadArgs {
  template: TemplateData;
  fields: FieldBox[];
  recipients: Recipient[];
  /** Cuenta con la que se inició sesión en la app: se ofrece primero para no elegir cuenta otra vez */
  preferredAccount?: string;
}

/**
 * La subida guardada de este lote, solo si quedó a medias y con el mismo diseño y datos
 * (para reanudarla sin duplicar ni mezclar PDF de dos versiones distintas).
 */
function loadUnfinishedBatch(batchKey: string, designKey: string, recipientIds: string[]): DriveBatch | null {
  const saved = loadDriveBatch(batchKey);
  if (!saved || saved.designKey !== designKey) return null;
  return pendingRecipientIds(saved, recipientIds).length > 0 ? saved : null;
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return 'Ocurrió un error inesperado con Google Drive.';
}

/**
 * Guarda cada certificado en el Google Drive del organizador. Los IDs se reservan antes de generar
 * los PDFs para que el QR de cada uno ya apunte a su archivo definitivo.
 */
export function useDriveUpload({ template, fields, recipients, preferredAccount }: UseDriveUploadArgs) {
  const clientId = getGoogleClientId();
  const needsDrive = usesDriveLink(fields);
  const recipientIds = useMemo(() => recipients.map((r) => r.id), [recipients]);
  const batchKey = useMemo(() => driveBatchKey(template.id, recipientIds), [template.id, recipientIds]);
  const designKey = useMemo(() => driveDesignKey(template, fields, recipients), [template, fields, recipients]);

  const [enabled, setEnabled] = useState<boolean>(Boolean(clientId) && needsDrive);
  const [folderName, setFolderName] = useState(() => defaultFolderName(template.name, new Date()));
  // Cuenta de Google conectada (donde se crea la carpeta); null hasta pulsar "Conectar con Google"
  const [accountEmail, setAccountEmail] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [status, setStatus] = useState<DriveUploadStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [batch, setBatch] = useState<DriveBatch | null>(() => loadUnfinishedBatch(batchKey, designKey, recipientIds));
  const [failedIds, setFailedIds] = useState<string[]>([]);

  // La ventana de Google falló: se ofrece un enlace para conectar en otra pestaña
  const [windowFailed, setWindowFailed] = useState(false);
  const [tabUrl, setTabUrl] = useState<string | null>(null);
  // Cambia para preparar un enlace nuevo: cada uno sirve para una sola conexión
  const [tabAttempt, setTabAttempt] = useState(0);

  const sessionRef = useRef<DriveSession | null>(null);
  const clientRef = useRef<DriveClient | null>(null);
  const batchRef = useRef<DriveBatch | null>(batch);
  const poolRef = useRef<ReturnType<typeof createTaskPool> | null>(null);
  const authLostRef = useRef(false);

  const active = enabled && Boolean(clientId);

  // Cargar el script de Google al activar la opción, para que la ventana de acceso se abra
  // directamente en el clic de "Conectar con Google" sin que el navegador la bloquee.
  useEffect(() => {
    if (!active || sessionRef.current || !clientId) return;
    let cancelled = false;
    prepareDriveSession(clientId)
      .then((session) => {
        if (cancelled) return;
        sessionRef.current = session;
        clientRef.current = createDriveClient({ getToken: session.getToken, onUnauthorized: session.invalidate });
      })
      .catch((err) => !cancelled && setErrorMessage(describeError(err)));
    return () => {
      cancelled = true;
    };
  }, [active, clientId]);

  /** Lo que hace la app cuando la persona termina de conectar en la otra pestaña */
  const handleTabResult = async (error: Error | null) => {
    if (error) {
      setErrorMessage(describeError(error));
      return;
    }
    const session = sessionRef.current;
    const client = clientRef.current;
    if (!session || !client) return;
    setConnecting(true);
    setErrorMessage(null);
    try {
      const email = await client.getAccountEmail();
      const batchAccount = batchRef.current?.accountEmail;
      if (status === 'needsAuth' && batchAccount && !sameAccount(email, batchAccount)) {
        // La carpeta del lote está en la otra cuenta: con esta no se puede terminar la subida
        session.invalidate();
        throw new DriveAuthError(`Elige la cuenta ${batchAccount}: ahí está la carpeta de estos certificados.`);
      }
      setAccountEmail(email);
      setWindowFailed(false);
      if (status === 'needsAuth') setErrorMessage('Cuenta conectada. Pulsa «Reconectar y continuar» para subir el resto.');
    } catch (err) {
      setErrorMessage(describeError(err));
      setTabAttempt((n) => n + 1);
    } finally {
      setConnecting(false);
    }
  };
  const handleTabResultRef = useRef(handleTabResult);
  handleTabResultRef.current = handleTabResult;

  // El enlace se prepara antes del clic: un enlace normal no lo frenan los bloqueadores de ventanas
  const tabLoginHint = status === 'needsAuth' ? accountEmail ?? undefined : undefined;
  useEffect(() => {
    const session = sessionRef.current;
    if (!windowFailed || !session) return;
    const connection = session.connectInTab((error) => void handleTabResultRef.current(error), tabLoginHint);
    setTabUrl(connection.url);
    return () => {
      connection.cancel();
      setTabUrl(null);
    };
  }, [windowFailed, tabLoginHint, tabAttempt]);

  const updateBatch = (next: DriveBatch) => {
    batchRef.current = next;
    setBatch(next);
    saveDriveBatch(next);
  };

  /**
   * "Conectar": usa la cuenta de la sesión de la app si la hay (un clic en Permitir).
   * "Usar otra cuenta" (`chooseAccount`): abre la ventana de Google para elegir.
   */
  const connect = async (chooseAccount = false): Promise<void> => {
    const session = sessionRef.current;
    const client = clientRef.current;
    if (!session || !client) {
      setErrorMessage('El inicio de sesión de Google todavía se está cargando. Inténtalo en unos segundos.');
      return;
    }
    setConnecting(true);
    setErrorMessage(null);
    setWindowFailed(false);
    try {
      if (preferredAccount && !chooseAccount) await session.connectAs(preferredAccount);
      else await session.signIn();
      setAccountEmail(await client.getAccountEmail());
    } catch (err) {
      setAccountEmail(null);
      setErrorMessage(describeError(err));
      setWindowFailed(err instanceof GoogleWindowError);
    } finally {
      setConnecting(false);
    }
  };

  /**
   * Primer paso al pulsar "Generar". Debe llamarse antes de cualquier otro `await` del clic: si aún no hay
   * cuenta conectada (o el token venció), abre la ventana de Google ahí mismo, así no hace falta un botón aparte
   * para dar el permiso. Devuelve false si Drive no está activo.
   */
  const begin = async (): Promise<boolean> => {
    if (!active) return false;
    const session = sessionRef.current;
    const client = clientRef.current;
    if (!session || !client) {
      throw new DriveAuthError('El inicio de sesión de Google todavía se está cargando. Inténtalo en unos segundos.');
    }

    setStatus('preparing');
    setErrorMessage(null);
    setFailedIds([]);
    setWindowFailed(false);
    authLostRef.current = false;
    try {
      // Sin cuenta conectada: la de la sesión de la app (un clic en Permitir) o, sin sesión, elegir en Google
      if (accountEmail) await session.getToken(accountEmail);
      else if (preferredAccount) await session.connectAs(preferredAccount);
      else await session.signIn();

      const connectedEmail = await client.getAccountEmail();
      if (!accountEmail) {
        setAccountEmail(connectedEmail);
      } else if (!sameAccount(connectedEmail, accountEmail)) {
        // Si hubo que volver a entrar, confirmar que sigue siendo la misma cuenta antes de crear nada
        setAccountEmail(connectedEmail);
        throw new DriveAuthError(`Ahora estás conectado como ${connectedEmail}. Revisa la cuenta y vuelve a generar.`);
      }

      // Solo se reanuda una subida a medias con el mismo diseño; si ya terminó o cambió algo
      // (letra, páginas, QR, datos), volver a generar crea una carpeta nueva con los PDF nuevos
      const saved = loadUnfinishedBatch(batchKey, designKey, recipientIds);
      if (saved && (!saved.accountEmail || sameAccount(saved.accountEmail, connectedEmail))) {
        // Reanudar en la misma carpeta con los mismos IDs: nada se duplica
        updateBatch(saved);
      } else {
        const name = folderName.trim() || defaultFolderName(template.name, new Date());
        // La carpeta queda privada: solo cada PDF se comparte, para que nadie vea la lista completa
        const folder = await client.createFolder(name);

        const ids = await client.generateIds(recipientIds.length);
        updateBatch({
          batchKey,
          designKey,
          folderId: folder.id,
          folderName: name,
          accountEmail: connectedEmail,
          fileIds: Object.fromEntries(recipientIds.map((id, i) => [id, ids[i]])),
          uploaded: [],
          createdAt: new Date().toISOString(),
        });
      }
      poolRef.current = createTaskPool(UPLOAD_CONCURRENCY);
      setStatus('uploading');
      return true;
    } catch (err) {
      // Si solo falló la ventana, seguir en las opciones: ahí está el enlace para conectar en una pestaña
      const onlyWindow = err instanceof GoogleWindowError;
      setWindowFailed(onlyWindow);
      setStatus(onlyWindow ? 'idle' : 'error');
      setErrorMessage(describeError(err));
      throw err;
    }
  };

  const contextFor = (recipientId: string): FieldContext => {
    const fileId = batchRef.current?.fileIds[recipientId];
    return fileId ? { driveUrl: driveFileUrl(fileId) } : {};
  };

  const uploadOne = async (recipientId: string, fileName: string, bytes: Uint8Array): Promise<void> => {
    const current = batchRef.current;
    const client = clientRef.current;
    if (!current || !client || current.uploaded.includes(recipientId)) return;
    if (authLostRef.current) {
      setFailedIds((prev) => (prev.includes(recipientId) ? prev : [...prev, recipientId]));
      return;
    }
    try {
      const fileId = current.fileIds[recipientId];
      await client.uploadPdf({ id: fileId, name: fileName, folderId: current.folderId, bytes });
      // Si esto falla, el reintento vuelve a subir (Drive responde 409 sin duplicar) y comparte de nuevo
      await client.shareWithAnyoneReader(fileId);
      const latest = batchRef.current!;
      updateBatch({ ...latest, uploaded: [...latest.uploaded, recipientId] });
      setFailedIds((prev) => prev.filter((id) => id !== recipientId));
    } catch (err) {
      if (err instanceof DriveAuthError) authLostRef.current = true;
      setFailedIds((prev) => (prev.includes(recipientId) ? prev : [...prev, recipientId]));
      if (!(err instanceof DriveAuthError)) setErrorMessage(describeError(err));
    }
  };

  /** Encola la subida de un certificado ya generado (espera si hay demasiadas en curso). */
  const enqueue = async (recipientId: string, fileName: string, bytes: Uint8Array): Promise<void> => {
    if (!poolRef.current) return;
    await poolRef.current.add(() => uploadOne(recipientId, fileName, bytes));
  };

  /** Espera a que terminen las subidas en curso y deja el estado final. */
  const finish = async (): Promise<void> => {
    if (!poolRef.current) return;
    await poolRef.current.drain();
    const current = batchRef.current;
    const pending = current ? pendingRecipientIds(current, recipientIds) : recipientIds;
    if (authLostRef.current && pending.length > 0) {
      setStatus('needsAuth');
      setErrorMessage('La sesión de Google expiró antes de terminar. Vuelve a conectar para subir el resto.');
    } else {
      setStatus(pending.length === 0 ? 'done' : 'error');
    }
  };

  /**
   * Sube lo que falta (fallidos o pendientes por sesión vencida). Llamar desde un clic,
   * porque puede abrir la ventana de Google.
   */
  const retryPending = async (pdfs: Record<string, { fileName: string; pdfBytes: Uint8Array }>): Promise<void> => {
    const session = sessionRef.current;
    const current = batchRef.current;
    if (!session || !current) return;
    setErrorMessage(null);
    setWindowFailed(false);
    try {
      await session.getToken(accountEmail ?? undefined);
    } catch (err) {
      setStatus('needsAuth');
      setErrorMessage(describeError(err));
      setWindowFailed(err instanceof GoogleWindowError);
      return;
    }
    authLostRef.current = false;
    poolRef.current = createTaskPool(UPLOAD_CONCURRENCY);
    setStatus('uploading');
    for (const id of pendingRecipientIds(current, recipientIds)) {
      const pdf = pdfs[id];
      if (pdf) await enqueue(id, pdf.fileName, pdf.pdfBytes);
    }
    await finish();
  };

  /** Empieza de cero en una carpeta nueva (descarta la subida guardada). */
  const startOver = () => {
    clearDriveBatch();
    batchRef.current = null;
    setBatch(null);
    setStatus('idle');
    setFailedIds([]);
    setErrorMessage(null);
  };

  const uploadedCount = batch ? batch.uploaded.filter((id) => recipientIds.includes(id)).length : 0;
  const resumable = status === 'idle' && batch !== null && uploadedCount < recipientIds.length;

  return {
    clientId,
    preferredAccount,
    needsDrive,
    enabled,
    setEnabled,
    active,
    folderName,
    setFolderName,
    accountEmail,
    connecting,
    connect,
    /** Enlace para conectar en otra pestaña; null si la ventana de Google no ha fallado */
    tabUrl,
    status,
    errorMessage,
    batch,
    uploadedCount,
    failedIds,
    resumable,
    folderUrl: batch ? driveFolderUrl(batch.folderId) : undefined,
    /** Enlace público del PDF de una persona, solo si ya está en Drive */
    linkFor: (recipientId: string) =>
      batch?.uploaded.includes(recipientId) ? driveFileUrl(batch.fileIds[recipientId]) : undefined,
    begin,
    contextFor,
    enqueue,
    finish,
    retryPending,
    startOver,
  };
}
