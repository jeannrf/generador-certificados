import React, { useRef, useState } from 'react';
import { ImagePlus, Loader2, X } from 'lucide-react';
import { EmailInlineImage, InlineImagePosition } from '../../domain/types';
import {
  INLINE_IMAGE_ACCEPT,
  inlineImageBytes,
  inlineImageDataUrl,
  prepareInlineImage,
} from '../../infra/email/inlineImage';

interface InlineImageFieldProps {
  image: EmailInlineImage | null;
  onChange: (image: EmailInlineImage | null) => void;
  disabled?: boolean;
}

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const POSITIONS: { value: InlineImagePosition; label: string }[] = [
  { value: 'top', label: 'Arriba del texto' },
  { value: 'bottom', label: 'Debajo del texto' },
];

/** Imagen opcional que se ve dentro del mensaje (banner, afiche o invitación) */
export const InlineImageField: React.FC<InlineImageFieldProps> = ({ image, onChange, disabled }) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setPreparing(true);
    setError(null);
    try {
      onChange(await prepareInlineImage(file, image?.position ?? 'top'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar la imagen.');
    } finally {
      setPreparing(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const openPicker = () => inputRef.current?.click();

  return (
    <div className="space-y-1">
      <span id="email-image-label" className="text-sm font-semibold text-[#0F2E2B] block">
        Imagen <span className="font-normal text-slate-500">(opcional)</span>
      </span>
      <input
        ref={inputRef}
        type="file"
        accept={INLINE_IMAGE_ACCEPT}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => handleFile(e.target.files?.[0])}
      />

      {image ? (
        <div className="rounded-[6px] border border-slate-300 bg-white p-2.5 space-y-2.5">
          <div className="flex items-center gap-3">
            <img
              src={inlineImageDataUrl(image)}
              alt=""
              className="h-14 w-20 shrink-0 rounded-[4px] border border-slate-200 bg-slate-50 object-cover"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-[#0F2E2B]" title={image.filename}>
                {image.filename}
              </p>
              <p className="text-xs tabular-nums text-slate-500">
                <span className="whitespace-nowrap">{image.width} × {image.height} px</span> ·{' '}
                <span className="whitespace-nowrap">{formatSize(inlineImageBytes(image))}</span>
              </p>
            </div>
            <button
              type="button"
              onClick={openPicker}
              disabled={disabled || preparing}
              className="text-xs font-semibold text-[#208077] hover:underline underline-offset-2 disabled:opacity-50 disabled:no-underline cursor-pointer disabled:cursor-not-allowed"
            >
              {preparing ? 'Cargando…' : 'Cambiar'}
            </button>
            <button
              type="button"
              onClick={() => {
                setError(null);
                onChange(null);
              }}
              disabled={disabled || preparing}
              aria-label="Quitar imagen"
              title="Quitar imagen"
              className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div
            role="radiogroup"
            aria-labelledby="email-image-label"
            className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs"
          >
            {POSITIONS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={image.position === value}
                disabled={disabled}
                onClick={() => onChange({ ...image, position: value })}
                className={`px-2 py-0.5 rounded-md font-medium transition-colors cursor-pointer disabled:cursor-not-allowed ${
                  image.position === value ? 'bg-[#208077] text-white font-semibold' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={openPicker}
          disabled={disabled || preparing}
          aria-labelledby="email-image-label"
          aria-describedby="email-image-hint"
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (!disabled && !preparing) handleFile(e.dataTransfer.files?.[0]);
          }}
          className={`w-full flex items-center gap-3 rounded-[6px] border border-dashed px-3 py-2.5 text-left transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077] ${
            dragOver ? 'border-[#208077] bg-[#f0faf9]' : 'border-slate-300 bg-white hover:border-[#208077] hover:bg-[#f0faf9]'
          }`}
        >
          {preparing ? (
            <Loader2 className="h-5 w-5 shrink-0 animate-spin text-[#208077]" />
          ) : (
            <ImagePlus className="h-5 w-5 shrink-0 text-[#208077]" />
          )}
          <span className="min-w-0">
            <span className="block text-sm font-semibold text-[#0F2E2B]">
              {preparing ? 'Preparando imagen…' : 'Añadir imagen'}
            </span>
            <span id="email-image-hint" className="block text-xs text-slate-500">
              Se ve dentro del mensaje. PNG, JPG o GIF.
            </span>
          </span>
        </button>
      )}

      {error && (
        <p role="alert" className="text-xs text-rose-700">
          {error}
        </p>
      )}
    </div>
  );
};
