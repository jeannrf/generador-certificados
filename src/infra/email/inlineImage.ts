import { EmailInlineImage, InlineImageMimeType, InlineImagePosition } from '../../domain/types';
import { uint8ArrayToBase64 } from './emailClient';

/** Mismo tope que valida el servidor */
export const INLINE_IMAGE_MAX_BYTES = 1024 * 1024;
/** Doble del ancho con que se muestra en el correo (600 px), para pantallas de alta densidad */
const MAX_WIDTH = 1200;
const ACCEPTED = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const INLINE_IMAGE_ACCEPT = ACCEPTED.join(',');

const STORAGE_KEY = 'mail_inline_image_v1';

async function loadImage(file: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No se pudo procesar la imagen.'))), type, quality)
  );
}

/**
 * Deja la imagen lista para el correo: PNG, JPG o GIF, hasta 1200 px de ancho y 1 MB.
 * Las fotos grandes se reducen; WebP se convierte (Outlook no lo muestra). Un GIF se envía tal cual para no perder la animación.
 */
export async function prepareInlineImage(file: File, position: InlineImagePosition = 'top'): Promise<EmailInlineImage> {
  if (!ACCEPTED.includes(file.type)) throw new Error('Elige una imagen PNG, JPG, GIF o WebP.');

  let img: HTMLImageElement;
  try {
    img = await loadImage(file);
  } catch {
    throw new Error('No se pudo leer la imagen. Prueba con otro archivo.');
  }
  const naturalWidth = img.naturalWidth;
  const naturalHeight = img.naturalHeight;

  let blob: Blob = file;
  let mimeType = file.type as InlineImageMimeType;
  let width = naturalWidth;
  let height = naturalHeight;

  if (file.type === 'image/gif') {
    if (file.size > INLINE_IMAGE_MAX_BYTES) throw new Error('El GIF supera 1 MB. Usa uno más liviano.');
  } else if (file.type === 'image/webp' || naturalWidth > MAX_WIDTH || file.size > INLINE_IMAGE_MAX_BYTES) {
    const scale = Math.min(1, MAX_WIDTH / naturalWidth);
    width = Math.max(1, Math.round(naturalWidth * scale));
    height = Math.max(1, Math.round(naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No se pudo procesar la imagen.');

    // PNG conserva la transparencia; si aun así pesa mucho, pasa a JPG sobre fondo blanco
    if (file.type === 'image/png') {
      ctx.drawImage(img, 0, 0, width, height);
      blob = await canvasToBlob(canvas, 'image/png');
      mimeType = 'image/png';
    }
    if (file.type !== 'image/png' || blob.size > INLINE_IMAGE_MAX_BYTES) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      blob = await canvasToBlob(canvas, 'image/jpeg', 0.85);
      mimeType = 'image/jpeg';
    }
    if (blob.size > INLINE_IMAGE_MAX_BYTES) throw new Error('La imagen sigue superando 1 MB. Usa una más liviana.');
  }

  const extension = mimeType === 'image/png' ? 'png' : mimeType === 'image/gif' ? 'gif' : 'jpg';
  const baseName = file.name.replace(/\.[^.]*$/, '').trim() || 'imagen';
  return {
    filename: `${baseName}.${extension}`,
    mimeType,
    base64: uint8ArrayToBase64(new Uint8Array(await blob.arrayBuffer())),
    width,
    height,
    position,
  };
}

/** Bytes reales de la imagen (base64 ocupa 4/3) */
export function inlineImageBytes(image: Pick<EmailInlineImage, 'base64'>): number {
  const padding = image.base64.endsWith('==') ? 2 : image.base64.endsWith('=') ? 1 : 0;
  return Math.floor((image.base64.length * 3) / 4) - padding;
}

export function inlineImageDataUrl(image: Pick<EmailInlineImage, 'mimeType' | 'base64'>): string {
  return `data:${image.mimeType};base64,${image.base64}`;
}

/** Se guarda aparte de la configuración: así un envío reanudado tras recargar lleva la misma imagen */
export function saveInlineImage(image: EmailInlineImage | null): boolean {
  try {
    if (image) localStorage.setItem(STORAGE_KEY, JSON.stringify(image));
    else localStorage.removeItem(STORAGE_KEY);
    return true;
  } catch (err) {
    console.warn('No se pudo guardar la imagen del correo en localStorage:', err);
    return false;
  }
}

export function loadInlineImage(): EmailInlineImage | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<EmailInlineImage>;
    if (
      typeof parsed.base64 !== 'string' ||
      typeof parsed.filename !== 'string' ||
      !['image/png', 'image/jpeg', 'image/gif'].includes(parsed.mimeType ?? '') ||
      typeof parsed.width !== 'number' ||
      typeof parsed.height !== 'number'
    ) {
      return null;
    }
    return { ...(parsed as EmailInlineImage), position: parsed.position === 'bottom' ? 'bottom' : 'top' };
  } catch {
    return null;
  }
}
