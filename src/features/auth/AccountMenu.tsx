import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, History, LogIn, LogOut } from 'lucide-react';
import { useAuth } from './AuthProvider';
import { GoogleSignInButton } from './GoogleSignInButton';

interface AccountMenuProps {
  onOpenHistory: () => void;
}

const triggerClass =
  'inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-2 rounded-[6px] border border-[#0F2E2B]/25 bg-white px-2 text-sm sm:px-3 font-semibold text-[#0F2E2B] transition-colors hover:border-[#208077] hover:text-[#208077] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077] focus-visible:ring-offset-2 cursor-pointer';

const itemClass =
  'flex min-h-11 w-full items-center gap-2.5 px-4 text-left text-sm font-semibold text-[#0F2E2B] hover:bg-[#F4F8F7] focus-visible:bg-[#F4F8F7] focus-visible:outline-none cursor-pointer';

/** Inicial del nombre o del correo, para el botón de cuenta */
function initialOf(text: string): string {
  return (text.trim()[0] ?? '?').toLocaleUpperCase('es');
}

/**
 * Botón de cuenta en la cabecera: "Iniciar sesión" abre el botón de Google;
 * con sesión, un menú con el historial y "Cerrar sesión".
 */
export const AccountMenu: React.FC<AccountMenuProps> = ({ onOpenHistory }) => {
  const { status, user, signOut } = useAuth();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Cerrar al hacer clic fuera o con Esc (devuelve el foco al botón)
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Al iniciar sesión desde el panel, se cierra solo
  useEffect(() => {
    if (status === 'signedIn') setOpen(false);
  }, [status]);

  if (status === 'disabled') return null;
  if (status === 'loading') {
    return <span className="inline-block h-10 w-10 rounded-[6px] bg-[#F4F8F7]" aria-hidden="true" />;
  }

  const label = user?.name || user?.email || '';

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={user ? `Cuenta de ${label}` : undefined}
        className={triggerClass}
      >
        {user ? (
          <>
            <span
              aria-hidden="true"
              className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[#208077] text-xs font-bold text-white"
            >
              {initialOf(label)}
            </span>
            <span className="hidden max-w-[10rem] truncate lg:inline">{user.name?.split(' ')[0] || user.email}</span>
            <ChevronDown
              className={`hidden h-4 w-4 transition-transform sm:block ${open ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </>
        ) : (
          <>
            <LogIn className="h-4 w-4 sm:hidden" aria-hidden="true" />
            {/* En móvil la cabecera no tiene sitio para el texto: queda el icono con su nombre accesible */}
            <span className="sr-only sm:not-sr-only">Iniciar sesión</span>
          </>
        )}
      </button>

      {open && (
        <div
          id={panelId}
          className="absolute right-0 top-full z-50 mt-2 w-[min(20rem,calc(100vw-2rem))] overflow-hidden rounded-[6px] border border-[#0F2E2B]/15 bg-white shadow-[0_16px_32px_-16px_rgba(15,46,43,0.35)] animate-fadeIn"
        >
          {user ? (
            <>
              <div className="border-b border-[#0F2E2B]/10 px-4 py-3">
                {user.name && <p className="truncate text-sm font-semibold text-[#0F2E2B]">{user.name}</p>}
                <p className="truncate text-sm text-[#4B635F]">{user.email}</p>
              </div>
              <button
                type="button"
                className={itemClass}
                onClick={() => {
                  setOpen(false);
                  onOpenHistory();
                }}
              >
                <History className="h-4 w-4 text-[#208077]" aria-hidden="true" />
                Historial
              </button>
              <button
                type="button"
                className={`${itemClass} border-t border-[#0F2E2B]/10`}
                onClick={async () => {
                  setOpen(false);
                  await signOut();
                }}
              >
                <LogOut className="h-4 w-4 text-[#4B635F]" aria-hidden="true" />
                Cerrar sesión
              </button>
            </>
          ) : (
            <div className="space-y-3 p-4">
              <div>
                <p className="text-base font-bold text-[#0F2E2B]">Inicia sesión</p>
                <p className="mt-1 text-sm leading-snug text-[#4B635F]">
                  Para guardar tu historial y enviar correos. Generar certificados no lo necesita.
                </p>
              </div>
              <GoogleSignInButton width={272} />
            </div>
          )}
        </div>
      )}
    </div>
  );
};
