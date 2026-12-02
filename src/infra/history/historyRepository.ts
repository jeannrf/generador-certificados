import type { SupabaseClient } from '@supabase/supabase-js';
import {
  BatchEmailUpdate,
  BatchKind,
  BatchRow,
  BatchRowInput,
  BatchSummary,
  HISTORY_LIMITS,
  storageFileName,
} from '../../domain/history';

/**
 * Lectura y escritura del historial en Supabase (ADR-012).
 * Las reglas de la base de datos garantizan que cada usuario solo toca lo suyo; aquí no se confía en el cliente.
 */

export const LIST_BUCKET = 'listas';
/** PostgREST acepta lotes grandes, pero en trozos los errores son más claros y el cuerpo no crece sin límite */
const ROW_CHUNK = 500;
const PAGE_SIZE = 1000;

export class HistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryError';
  }
}

function fail(action: string, error: { message?: string } | null): never {
  // El detalle técnico va a la consola; al usuario, un mensaje entendible
  console.error(`historial: ${action}`, error);
  throw new HistoryError(`No se pudo ${action}. Revisa tu conexión e inténtalo de nuevo.`);
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface CreateBatchInput {
  kind: BatchKind;
  title: string;
  templateName?: string;
  listFile?: { name: string; blob: Blob } | null;
  drive?: { folderId: string; folderName: string; account?: string } | null;
  rows: BatchRowInput[];
}

export function createHistoryRepository(supabase: SupabaseClient) {
  async function currentUserId(): Promise<string> {
    const { data } = await supabase.auth.getSession();
    const id = data.session?.user.id;
    if (!id) throw new HistoryError('Inicia sesión para guardar en tu historial.');
    return id;
  }

  async function upsertRows(batchId: string, rows: (BatchRowInput | BatchEmailUpdate)[]): Promise<void> {
    for (const part of chunks(rows, ROW_CHUNK)) {
      const { error } = await supabase
        .from('batch_rows')
        .upsert(part.map((r) => ({ ...r, batch_id: batchId })), { onConflict: 'batch_id,recipient_key' });
      if (error) fail('guardar el detalle del lote', error);
    }
  }

  return {
    /** Crea el lote, sube la lista original y guarda una fila por persona. Devuelve el ID del lote. */
    async createBatch(input: CreateBatchInput): Promise<string> {
      const userId = await currentUserId();
      const { data, error } = await supabase
        .from('batches')
        .insert({
          kind: input.kind,
          title: input.title.slice(0, HISTORY_LIMITS.title),
          template_name: input.templateName?.slice(0, HISTORY_LIMITS.fileName) ?? null,
          list_file_name: input.listFile?.name.slice(0, HISTORY_LIMITS.fileName) ?? null,
          drive_folder_id: input.drive?.folderId ?? null,
          drive_folder_name: input.drive?.folderName ?? null,
          drive_account: input.drive?.account ?? null,
        })
        .select('id')
        .single();
      if (error || !data) fail('crear el lote en tu historial', error);
      const batchId = data.id as string;

      if (input.listFile) {
        const path = `${userId}/${batchId}/${storageFileName(input.listFile.name)}`;
        const upload = await supabase.storage
          .from(LIST_BUCKET)
          .upload(path, input.listFile.blob, { upsert: true, contentType: input.listFile.blob.type || undefined });
        // Sin la lista el lote igual sirve: se guarda el detalle y se avisa en la consola
        if (upload.error) console.error('historial: no se pudo subir la lista', upload.error);
        else await supabase.from('batches').update({ list_file_path: path }).eq('id', batchId);
      }

      await upsertRows(batchId, input.rows);
      return batchId;
    },

    /** Carpeta de Drive y enlaces de cada PDF (tras subir o reintentar) */
    async saveDrive(
      batchId: string,
      drive: { folderId: string; folderName: string; account?: string },
      rows: BatchRowInput[]
    ): Promise<void> {
      const { error } = await supabase
        .from('batches')
        .update({
          drive_folder_id: drive.folderId,
          drive_folder_name: drive.folderName,
          drive_account: drive.account ?? null,
        })
        .eq('id', batchId);
      if (error) fail('guardar la carpeta de Drive', error);
      await upsertRows(batchId, rows);
    },

    /** Remitente y asunto del envío de correos */
    async saveEmailSender(batchId: string, sender: string, subject: string): Promise<void> {
      const { error } = await supabase
        .from('batches')
        .update({ email_sender: sender.slice(0, HISTORY_LIMITS.email), email_subject: subject.slice(0, 200) })
        .eq('id', batchId);
      if (error) fail('guardar el remitente del envío', error);
    },

    /** Estado del correo de cada persona (no toca las columnas del certificado) */
    async saveEmailStatuses(batchId: string, updates: BatchEmailUpdate[]): Promise<void> {
      if (updates.length > 0) await upsertRows(batchId, updates);
    },

    async listBatches(limit = 100): Promise<BatchSummary[]> {
      const { data, error } = await supabase
        .from('batch_summaries')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) fail('cargar tu historial', error);
      return (data ?? []) as BatchSummary[];
    },

    async getBatchRows(batchId: string): Promise<BatchRow[]> {
      const all: BatchRow[] = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await supabase
          .from('batch_rows')
          .select(
            'batch_id, recipient_key, row_number, name, email, certificate_status, certificate_note, drive_file_id, email_status, email_note, email_sent_at'
          )
          .eq('batch_id', batchId)
          .order('row_number', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (error) fail('cargar el detalle del lote', error);
        all.push(...((data ?? []) as BatchRow[]));
        if (!data || data.length < PAGE_SIZE) return all;
      }
    },

    async downloadList(path: string): Promise<Blob> {
      const { data, error } = await supabase.storage.from(LIST_BUCKET).download(path);
      if (error || !data) fail('descargar la lista', error);
      return data;
    },

    /** Borra el lote, su detalle y su lista. Los PDFs en Google Drive no se tocan. */
    async deleteBatch(batch: Pick<BatchSummary, 'id' | 'list_file_path'>): Promise<void> {
      if (batch.list_file_path) {
        const removed = await supabase.storage.from(LIST_BUCKET).remove([batch.list_file_path]);
        if (removed.error) console.error('historial: no se pudo borrar la lista', removed.error);
      }
      const { error } = await supabase.from('batches').delete().eq('id', batch.id);
      if (error) fail('eliminar el lote', error);
    },
  };
}

export type HistoryRepository = ReturnType<typeof createHistoryRepository>;
