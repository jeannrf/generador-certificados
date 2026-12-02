import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { getSupabase } from '../../infra/supabase/client';
import { createHistoryRepository, HistoryRepository } from '../../infra/history/historyRepository';

/**
 * Sesión de la app (Supabase Auth con Google). La cuenta es opcional para generar certificados;
 * hace falta para el historial y para enviar correos (ADR-012).
 */

export interface AccountUser {
  id: string;
  email: string;
  name?: string;
}

type AuthStatus = 'disabled' | 'loading' | 'signedOut' | 'signedIn';

interface AuthContextValue {
  /** disabled: la app se desplegó sin Supabase (todo funciona como antes, sin cuentas) */
  status: AuthStatus;
  user: AccountUser | null;
  /** Token para la función de correo; null si no hay sesión */
  getAccessToken: () => Promise<string | null>;
  /** Credencial del botón de Google + nonce sin cifrar con el que se pidió */
  signInWithGoogleIdToken: (credential: string, nonce: string) => Promise<void>;
  signOut: () => Promise<void>;
  /** null sin sesión */
  history: HistoryRepository | null;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function toUser(session: Session | null): AccountUser | null {
  const u = session?.user;
  if (!u) return null;
  const meta = (u.user_metadata ?? {}) as Record<string, unknown>;
  const name = typeof meta.full_name === 'string' ? meta.full_name : typeof meta.name === 'string' ? meta.name : undefined;
  return { id: u.id, email: u.email ?? '', name };
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const supabase = getSupabase();
  const [status, setStatus] = useState<AuthStatus>(supabase ? 'loading' : 'disabled');
  const [user, setUser] = useState<AccountUser | null>(null);

  useEffect(() => {
    if (!supabase) return;
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      setUser(toUser(data.session));
      setStatus(data.session ? 'signedIn' : 'signedOut');
    });
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(toUser(session));
      setStatus(session ? 'signedIn' : 'signedOut');
    });
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, [supabase]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      getAccessToken: async () => {
        if (!supabase) return null;
        const { data } = await supabase.auth.getSession();
        return data.session?.access_token ?? null;
      },
      signInWithGoogleIdToken: async (credential, nonce) => {
        if (!supabase) throw new Error('Las cuentas no están disponibles en este sitio.');
        const { error } = await supabase.auth.signInWithIdToken({ provider: 'google', token: credential, nonce });
        if (error) {
          console.error('auth: Supabase rechazó el inicio de sesión', error);
          throw new Error('No se pudo iniciar sesión. Intenta de nuevo.');
        }
      },
      signOut: async () => {
        await supabase?.auth.signOut();
      },
      history: supabase && user ? createHistoryRepository(supabase) : null,
    }),
    [supabase, status, user]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

const FALLBACK: AuthContextValue = {
  status: 'disabled',
  user: null,
  getAccessToken: async () => null,
  signInWithGoogleIdToken: async () => {
    throw new Error('Las cuentas no están disponibles.');
  },
  signOut: async () => {},
  history: null,
};

/** Fuera del proveedor (p. ej. en pruebas de componentes) se comporta como "sin cuentas" */
export function useAuth(): AuthContextValue {
  return useContext(AuthContext) ?? FALLBACK;
}
