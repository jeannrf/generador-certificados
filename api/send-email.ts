import type { VercelRequest, VercelResponse } from '@vercel/node';
// Con "type": "module", Node exige la extensión en imports relativos; sin ella la función falla con un 500
import { clientIp } from './_lib/emailGuard.js';
import { processSendEmail } from './_lib/sendEmailCore.js';
import { dailyLimitPerUser } from './_lib/supabaseServer.js';

// Sin cabeceras CORS: solo la propia app (mismo origen) puede llamar a esta función
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const result = await processSendEmail({
    method: req.method,
    origin: req.headers.origin,
    host: req.headers.host,
    ip: clientIp(req.headers),
    authorization: req.headers.authorization,
    body: req.body,
    env: {
      user: process.env.GMAIL_USER,
      pass: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
      allowedOrigins: process.env.ALLOWED_ORIGINS,
      production: process.env.VERCEL_ENV === 'production',
      supabase: { url: process.env.VITE_SUPABASE_URL, secretKey: process.env.SUPABASE_SECRET_KEY },
      dailyLimitPerUser: dailyLimitPerUser(process.env.EMAIL_DAILY_LIMIT_PER_USER),
    },
  });
  for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
  return res.status(result.status).json(result.json);
}
