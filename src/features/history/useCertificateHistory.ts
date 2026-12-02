import { useCallback, useEffect, useRef, useState } from 'react';
import { Recipient } from '../../domain/types';
import { DriveBatch } from '../../domain/drive';
import { batchTitle, buildCertificateRows } from '../../domain/history';
import { useAuth } from '../auth/AuthProvider';

export interface GenerationResult {
  /** IDs de las personas cuyo PDF se creó */
  generated: string[];
  /** ID → motivo del error */
  failed: Record<string, string>;
}

export type HistorySaveState = 'disabled' | 'signedOut' | 'waiting' | 'saving' | 'saved' | 'error';

interface Args {
  /** Toda la lista, incluidas las filas con errores (quedan como "No generado") */
  recipients: Recipient[];
  templateName: string;
  listFile: { name: string; blob: Blob } | null;
  /** null hasta que termina la generación */
  result: GenerationResult | null;
  drive: DriveBatch | null;
  /** false mientras Drive sigue subiendo: se espera para guardar los enlaces */
  driveSettled: boolean;
}

function driveFileIds(drive: DriveBatch | null): Record<string, string> {
  if (!drive) return {};
  return Object.fromEntries(drive.uploaded.map((id) => [id, drive.fileIds[id]]).filter(([, fileId]) => fileId));
}

/**
 * Guarda el lote de certificados en el historial de la cuenta al terminar de generar.
 * Si no había sesión, se guarda en cuanto la persona la inicia (los datos siguen en memoria).
 */
export function useCertificateHistory({ recipients, templateName, listFile, result, drive, driveSettled }: Args) {
  const { status, history, user } = useAuth();
  const [batchId, setBatchId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const creatingRef = useRef<Promise<string | null> | null>(null);
  const savedUploadsRef = useRef(0);

  // Otra cuenta (o cerrar sesión): el lote guardado era de la anterior
  const userId = user?.id ?? null;
  useEffect(() => {
    creatingRef.current = null;
    setBatchId(null);
    setError(null);
  }, [userId]);

  const create = useCallback((): Promise<string | null> => {
    if (creatingRef.current) return creatingRef.current;
    if (!history || !result) return Promise.resolve(null);
    setSaving(true);
    setError(null);
    const drive_ = drive;
    const promise = history
      .createBatch({
        kind: 'certificates',
        title: batchTitle('certificates', templateName, new Date()),
        templateName,
        listFile,
        drive: drive_ ? { folderId: drive_.folderId, folderName: drive_.folderName, account: drive_.accountEmail } : null,
        rows: buildCertificateRows(recipients, { ...result, driveFileIds: driveFileIds(drive_) }),
      })
      .then((id) => {
        savedUploadsRef.current = drive_?.uploaded.length ?? 0;
        setBatchId(id);
        return id;
      })
      .catch((err) => {
        creatingRef.current = null;
        setError(err instanceof Error ? err.message : 'No se pudo guardar en tu historial.');
        return null;
      })
      .finally(() => setSaving(false));
    creatingRef.current = promise;
    return promise;
  }, [history, result, drive, templateName, listFile, recipients]);

  // Guardar al terminar (o al iniciar sesión después), cuando Drive ya no está subiendo
  useEffect(() => {
    if (result && history && driveSettled && !batchId && !creatingRef.current && !error) create();
  }, [result, history, driveSettled, batchId, error, create]);

  // Tras reintentar en Drive, guardar los enlaces nuevos
  useEffect(() => {
    if (!history || !batchId || !drive || !driveSettled || !result) return;
    if (drive.uploaded.length <= savedUploadsRef.current) return;
    savedUploadsRef.current = drive.uploaded.length;
    history
      .saveDrive(
        batchId,
        { folderId: drive.folderId, folderName: drive.folderName, account: drive.accountEmail },
        buildCertificateRows(recipients, { ...result, driveFileIds: driveFileIds(drive) })
      )
      .catch((err) => setError(err instanceof Error ? err.message : 'No se pudieron guardar los enlaces de Drive.'));
  }, [history, batchId, drive, driveSettled, result, recipients]);

  let state: HistorySaveState;
  if (status === 'disabled') state = 'disabled';
  else if (status !== 'signedIn') state = 'signedOut';
  else if (batchId) state = 'saved';
  else if (saving) state = 'saving';
  else if (error) state = 'error';
  else state = 'waiting';

  return {
    state,
    error,
    batchId,
    retry: () => {
      setError(null);
      create();
    },
    /** Lote donde registrar el envío de correos (espera a que termine de guardarse) */
    ensureBatchId: async (): Promise<string | null> => batchId ?? (creatingRef.current ? creatingRef.current : create()),
  };
}
