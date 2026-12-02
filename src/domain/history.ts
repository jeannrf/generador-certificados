/**
 * Reglas puras del historial por cuenta (ADR-012). La lectura y escritura en Supabase vive en infra/history.
 * No se guardan PDFs: solo la lista original y el resultado de cada fila.
 */
import { EmailDeliveryRecord, Recipient } from './types';

export type BatchKind = 'certificates' | 'mail';
export type CertificateStatus = 'generated' | 'failed' | 'skipped' | 'not_applicable';
export type HistoryEmailStatus = 'not_sent' | 'sent' | 'failed' | 'unconfirmed';

/** Valor de `email_sender` cuando el correo sale del Gmail de Uniautomate */
export const APP_SENDER = 'app';

/** Límites de texto, iguales a los de la base de datos (supabase/migrations) */
export const HISTORY_LIMITS = {
  title: 200,
  name: 300,
  email: 320,
  note: 500,
  key: 100,
  fileName: 200,
};

/** Una fila de `batch_rows` tal como se envía a la base de datos */
export interface BatchRowInput {
  recipient_key: string;
  row_number: number;
  name: string | null;
  email: string | null;
  certificate_status: CertificateStatus;
  certificate_note: string | null;
  drive_file_id: string | null;
}

/** Solo las columnas del correo: al guardarlas no se pisa lo que ya se registró del certificado */
export interface BatchEmailUpdate {
  recipient_key: string;
  row_number: number;
  name: string | null;
  email: string | null;
  email_status: HistoryEmailStatus;
  email_note: string | null;
  email_sent_at: string | null;
}

export interface BatchRow extends BatchRowInput {
  batch_id: string;
  email_status: HistoryEmailStatus;
  email_note: string | null;
  email_sent_at: string | null;
}

export interface BatchSummary {
  id: string;
  kind: BatchKind;
  title: string;
  template_name: string | null;
  list_file_name: string | null;
  list_file_path: string | null;
  drive_folder_id: string | null;
  drive_folder_name: string | null;
  drive_account: string | null;
  email_sender: string | null;
  email_subject: string | null;
  created_at: string;
  updated_at: string;
  total_rows: number;
  generated_count: number;
  not_generated_count: number;
  emails_sent: number;
  emails_failed: number;
}

function clip(value: string | undefined | null, max: number): string | null {
  const text = (value ?? '').trim();
  return text ? text.slice(0, max) : null;
}

/** Resultado de generar el lote, por persona */
export interface GenerationOutcome {
  /** IDs de las personas cuyo PDF se creó */
  generated: Iterable<string>;
  /** ID de la persona → motivo por el que falló */
  failed?: Record<string, string>;
  /** ID de la persona → ID de su PDF en Google Drive (solo los subidos) */
  driveFileIds?: Record<string, string>;
}

/**
 * Una fila por persona de la lista, incluidas las que no se generaron porque tenían errores,
 * para que el historial muestre a quién le falta su certificado y por qué.
 */
export function buildCertificateRows(recipients: Recipient[], outcome: GenerationOutcome): BatchRowInput[] {
  const generated = new Set(outcome.generated);
  const failed = outcome.failed ?? {};
  const driveIds = outcome.driveFileIds ?? {};

  return recipients.map((r) => {
    const blocking = r.issues.find((i) => i.severity === 'error');
    let status: CertificateStatus;
    let note: string | null = null;
    if (generated.has(r.id)) {
      status = 'generated';
    } else if (blocking) {
      status = 'skipped';
      note = blocking.message;
    } else {
      status = 'failed';
      note = failed[r.id] ?? 'No se llegó a generar (se canceló o se interrumpió).';
    }
    return {
      recipient_key: r.id.slice(0, HISTORY_LIMITS.key),
      row_number: r.rowNumber,
      name: clip(r.name, HISTORY_LIMITS.name),
      email: clip(r.email, HISTORY_LIMITS.email),
      certificate_status: status,
      certificate_note: clip(note, HISTORY_LIMITS.note),
      drive_file_id: status === 'generated' ? driveIds[r.id] ?? null : null,
    };
  });
}

/** Filas de un lote de solo correos: no hay certificado */
export function buildMailRows(recipients: Recipient[]): BatchRowInput[] {
  return recipients.map((r) => ({
    recipient_key: r.id.slice(0, HISTORY_LIMITS.key),
    row_number: r.rowNumber,
    name: clip(r.name, HISTORY_LIMITS.name),
    email: clip(r.email, HISTORY_LIMITS.email),
    certificate_status: 'not_applicable',
    certificate_note: null,
    drive_file_id: null,
  }));
}

const EMAIL_STATUS: Record<EmailDeliveryRecord['status'], HistoryEmailStatus> = {
  sent: 'sent',
  error: 'failed',
  // Se estaba enviando cuando se cerró la página: no se sabe si llegó
  sending: 'unconfirmed',
  pending: 'not_sent',
  skipped: 'not_sent',
};

/** Estado del correo de cada persona para guardarlo en el historial */
export function buildEmailUpdates(recipients: Recipient[], records: EmailDeliveryRecord[]): BatchEmailUpdate[] {
  const byId = new Map(recipients.map((r) => [r.id, r]));
  return records.map((record) => {
    const r = byId.get(record.recipientId);
    const status = EMAIL_STATUS[record.status];
    return {
      recipient_key: record.recipientId.slice(0, HISTORY_LIMITS.key),
      row_number: r?.rowNumber ?? 0,
      name: clip(r?.name ?? record.name, HISTORY_LIMITS.name),
      email: clip(record.email, HISTORY_LIMITS.email),
      email_status: status,
      email_note: status === 'failed' ? clip(record.errorMessage, HISTORY_LIMITS.note) : null,
      email_sent_at: status === 'sent' ? record.sentAt ?? null : null,
    };
  });
}

/** Nombre del lote en el historial */
export function batchTitle(kind: BatchKind, source: string | undefined, date: Date): string {
  const base = (source ?? '').replace(/\.(pdf|png|jpe?g|xlsx|xls|csv|txt)$/i, '').trim();
  const day = date.toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric' });
  const prefix = kind === 'certificates' ? 'Certificados' : 'Correos';
  return `${prefix}${base ? ` · ${base}` : ''} · ${day}`.slice(0, HISTORY_LIMITS.title);
}

/** Nombre seguro para guardar la lista en Storage (sin carpetas ni caracteres raros) */
export function storageFileName(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase().replace(/[^a-z0-9.]/g, '') : '';
  const base = (dot > 0 ? name.slice(0, dot) : name)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${base || 'lista'}${ext}`;
}

export const CERTIFICATE_STATUS_LABEL: Record<CertificateStatus, string> = {
  generated: 'Generado',
  failed: 'Falló',
  skipped: 'No generado',
  not_applicable: '—',
};

export const EMAIL_STATUS_LABEL: Record<HistoryEmailStatus, string> = {
  not_sent: 'No enviado',
  sent: 'Enviado',
  failed: 'Falló',
  unconfirmed: 'Sin confirmar',
};

/** Filas del Excel de resultados que se descarga desde el historial */
export function buildResultsSheet(kind: BatchKind, rows: BatchRow[], driveUrl: (id: string) => string) {
  return [...rows]
    .sort((a, b) => a.row_number - b.row_number)
    .map((r) => {
      const base: Record<string, string | number> = {
        Fila: r.row_number,
        Nombre: r.name ?? '',
        Correo: r.email ?? '',
      };
      if (kind === 'certificates') {
        base.Certificado = CERTIFICATE_STATUS_LABEL[r.certificate_status];
        base['Motivo'] = r.certificate_note ?? '';
        base['Enlace en Drive'] = r.drive_file_id ? driveUrl(r.drive_file_id) : '';
      }
      base['Correo enviado'] = EMAIL_STATUS_LABEL[r.email_status];
      base['Fecha de envío'] = r.email_sent_at
        ? new Date(r.email_sent_at).toLocaleString('es-PE', { dateStyle: 'short', timeStyle: 'short' })
        : '';
      base['Error del correo'] = r.email_note ?? '';
      return base;
    });
}
