import React from 'react';
import { ExternalLink } from 'lucide-react';

/** Respaldo cuando el navegador no deja abrir la ventana de Google. */
export const ConnectInTabLink: React.FC<{
  url: string;
  /** Lo que la persona no pierde, p. ej. "tu lista y tu diseño" */
  keeps: string;
}> = ({ url, keeps }) => (
  <span className="mt-2 block space-y-1.5 text-sm">
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-9 items-center gap-1.5 rounded-[6px] border border-slate-300 bg-white px-3 font-semibold text-[#0F2E2B] transition-colors hover:border-[#208077] hover:text-[#208077] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077]"
    >
      Conectar en otra pestaña <ExternalLink className="h-4 w-4" aria-hidden="true" />
    </a>
    <span className="block text-slate-600">No cierres esta página: {keeps} siguen aquí.</span>
  </span>
);
