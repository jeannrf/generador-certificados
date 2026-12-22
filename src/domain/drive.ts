import { FieldBox, Recipient, TemplateData } from './types';

/**
 * Reglas puras para guardar los certificados en Google Drive (ver ADR-010).
 * La API real vive en infra/drive.
 */

/** La API reserva como máximo 1.000 IDs por pedido (files.generateIds). */
export const DRIVE_MAX_IDS_PER_REQUEST = 1000;
/** La subida "multipart" es para archivos de hasta 5 MB; los más grandes usan subida reanudable. */
export const DRIVE_MULTIPART_LIMIT_BYTES = 5 * 1024 * 1024;

export function driveFileUrl(fileId: string): string {
  return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
}

export function driveFolderUrl(folderId: string): string {
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

/** URL de ejemplo para las vistas previas (el QR real se genera con el ID reservado en Drive). */
export const SAMPLE_DRIVE_URL = 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view';

/** Nombre por defecto de la carpeta: "Certificados - <plantilla> - AAAA-MM-DD" */
export function defaultFolderName(templateName: string, date: Date): string {
  const base = templateName.replace(/\.(pdf|png|jpe?g)$/i, '').trim() || 'Plantilla';
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return `Certificados - ${base} - ${day}`;
}

/** Gmail y Workspace no distinguen mayúsculas en el correo. */
export function sameAccount(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Divide `count` en pedidos que respetan el máximo de la API. */
export function idRequestSizes(count: number): number[] {
  const sizes: number[] = [];
  for (let remaining = count; remaining > 0; remaining -= DRIVE_MAX_IDS_PER_REQUEST) {
    sizes.push(Math.min(remaining, DRIVE_MAX_IDS_PER_REQUEST));
  }
  return sizes;
}

/** Estado persistido de una subida, para poder reanudarla sin duplicar archivos. */
export interface DriveBatch {
  /** Plantilla + personas: una subida solo se reanuda para el mismo lote */
  batchKey: string;
  folderId: string;
  folderName: string;
  /** Huella del diseño y los datos con que se generaron los PDF: si cambia, no se reanuda */
  designKey?: string;
  /** Cuenta de Google dueña de la carpeta */
  accountEmail?: string;
  /** ID reservado en Drive para el certificado de cada persona */
  fileIds: Record<string, string>;
  /** Personas cuyo PDF ya está confirmado en Drive */
  uploaded: string[];
  createdAt: string;
}

export function driveBatchKey(templateId: string, recipientIds: string[]): string {
  return `${templateId}::${[...recipientIds].sort().join(',')}`;
}

export function pendingRecipientIds(batch: DriveBatch, recipientIds: string[]): string[] {
  const done = new Set(batch.uploaded);
  return recipientIds.filter((id) => !done.has(id));
}

/** Hash corto y estable (cyrb53): no es para seguridad, solo para detectar cambios. */
function hashString(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Huella de todo lo que cambia el contenido de los PDF: páginas de la plantilla, campos (posición, letra,
 * QR…) y los datos de cada persona. Una subida a medias solo se reanuda si la huella es la misma; si no,
 * los PDF ya subidos tendrían el diseño viejo y los demás el nuevo.
 */
export function driveDesignKey(template: TemplateData, fields: FieldBox[], recipients: Recipient[]): string {
  return hashString(
    JSON.stringify({
      pages: template.pages.map((p) => [p.id, p.widthPt, p.heightPt, p.bytes.length]),
      fields,
      recipients: recipients.map((r) => [r.id, r.name, r.extra, r.customField ?? null]),
    })
  );
}
