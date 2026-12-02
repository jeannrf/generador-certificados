import React from 'react';
import { Button } from '../../ui/Button';
import { GoogleSignInButton } from '../auth/GoogleSignInButton';
import { HistorySaveState } from './useCertificateHistory';

interface HistoryDeliveryRowProps {
  history: { state: HistorySaveState; error: string | null; retry: () => void };
}

/** Fila "Tu historial" de la tabla de entrega del paso 5. */
export const HistoryDeliveryRow: React.FC<HistoryDeliveryRowProps> = ({ history }) => {
  if (history.state === 'disabled') return null;

  const status: Record<Exclude<HistorySaveState, 'disabled'>, React.ReactNode> = {
    signedOut: <span className="text-slate-700">Sin guardar. Inicia sesión para guardarlo.</span>,
    waiting: <span className="text-slate-700">Guardando…</span>,
    saving: <span className="text-slate-700">Guardando…</span>,
    saved: <span className="font-semibold text-[#208077]">Guardado</span>,
    error: <span className="text-rose-700">{history.error ?? 'No se pudo guardar.'}</span>,
  };

  return (
    <>
      <tr className="align-top">
        <th scope="row" className="px-4 py-4 text-left font-semibold text-[#0F2E2B] sm:px-5">
          Tu historial
          <span className="hidden text-sm font-normal text-slate-600 sm:block">La lista y el resultado por persona, sin los PDF</span>
        </th>
        <td className="px-4 py-4" aria-live="polite">
          {status[history.state]}
        </td>
        <td className="px-4 py-4 text-right sm:px-5">
          {history.state === 'saved' && (
            <a
              href="#historial"
              className="whitespace-nowrap text-sm font-semibold text-[#208077] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077] rounded-[4px]"
            >
              Ver historial
            </a>
          )}
          {history.state === 'error' && (
            <Button size="sm" variant="outline" onClick={history.retry}>
              Reintentar
            </Button>
          )}
        </td>
      </tr>
      {history.state === 'signedOut' && (
        <tr className="!border-t-0">
          <td colSpan={3} className="px-4 pb-4 sm:px-5">
            <GoogleSignInButton width={240} />
          </td>
        </tr>
      )}
    </>
  );
};
