import { DAILY_WINDOW_MS } from '../../domain/email';

// Compartido por ambos servicios. Con la cuenta de Gmail propia se lleva un registro por cuenta.
const SEND_LOG_KEY = 'email_send_log_v1';
const keyFor = (account?: string) => (account ? `${SEND_LOG_KEY}:${account.trim().toLowerCase()}` : SEND_LOG_KEY);

const prune = (timestamps: number[]) => {
  const now = Date.now();
  return timestamps.filter((t) => typeof t === 'number' && now - t < DAILY_WINDOW_MS);
};

/**
 * Marcas de tiempo de los correos enviados con éxito en las últimas 24 h desde este navegador
 */
export function loadSendLog(account?: string): number[] {
  try {
    const raw = localStorage.getItem(keyFor(account));
    return raw ? prune(JSON.parse(raw)) : [];
  } catch (err) {
    console.warn('Error leyendo el registro de envíos desde localStorage:', err);
    return [];
  }
}

/**
 * Registra un correo enviado con éxito y devuelve el registro actualizado
 */
export function recordSentEmail(account?: string): number[] {
  const updated = [...loadSendLog(account), Date.now()];
  try {
    localStorage.setItem(keyFor(account), JSON.stringify(updated));
  } catch (err) {
    console.warn('No se pudo guardar el registro de envíos en localStorage:', err);
  }
  return updated;
}
