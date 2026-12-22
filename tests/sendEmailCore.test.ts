import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Gmail se simula: se verifica qué recibiría nodemailer sin enviar nada
const { sendMail, createTransport } = vi.hoisted(() => {
  const sendMail = vi.fn();
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});
vi.mock('nodemailer', () => ({ default: { createTransport } }));

import { processSendEmail, SendEmailDeps, SendEmailInput } from '../api/_lib/sendEmailCore';
import type { SupabaseServer } from '../api/_lib/supabaseServer';

const HOST = 'uniautomate.vercel.app';
const PDF_BASE64 = Buffer.from('%PDF-1.7\n%certificado').toString('base64');
const body = { to: 'ana@uni.pe', subject: 'Tu certificado', html: '<p>Hola Ana</p>', senderName: 'Equipo UNI' };

let nextIp = 0;
/** Cada petición usa una IP nueva salvo que se indique, para no compartir el límite entre pruebas. */
function request(overrides: Partial<SendEmailInput> = {}): SendEmailInput {
  return {
    method: 'POST',
    origin: `https://${HOST}`,
    host: HOST,
    ip: `10.0.0.${nextIp++}`,
    authorization: 'Bearer token-valido',
    body,
    env: {
      user: 'app@gmail.com',
      pass: 'clave-de-app',
      production: true,
      supabase: { url: 'https://proyecto.supabase.co', secretKey: 'sb_secret_prueba' },
      dailyLimitPerUser: 600,
    },
    ...overrides,
  };
}

/** Supabase simulado: un usuario válido y un cupo diario en memoria */
let quota: { used: number; released: number };
/** Cupo sin cuenta: por clave (hash de IP) */
let anon: Map<string, number>;
let supabase: SupabaseServer;
const deps: SendEmailDeps = { supabase: () => supabase };

function send(input: SendEmailInput) {
  return processSendEmail(input, deps);
}

beforeEach(() => {
  sendMail.mockReset().mockResolvedValue({ messageId: '<id-1@gmail.com>' });
  createTransport.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  quota = { used: 0, released: 0 };
  anon = new Map();
  supabase = {
    getUser: vi.fn(async (token: string) => (token === 'token-valido' ? { id: 'user-1', email: 'org@uni.pe' } : null)),
    consumeQuota: vi.fn(async (_id: string, limit: number) => {
      if (quota.used >= limit) return -1;
      quota.used++;
      return limit - quota.used;
    }),
    remainingQuota: vi.fn(async (_id: string, limit: number) => Math.max(limit - quota.used, 0)),
    releaseQuota: vi.fn(async () => {
      quota.used--;
      quota.released++;
    }),
    consumeQuotaAnon: vi.fn(async (key: string, limit: number) => {
      const used = anon.get(key) ?? 0;
      if (used >= limit) return -1;
      anon.set(key, used + 1);
      return limit - used - 1;
    }),
    remainingQuotaAnon: vi.fn(async (key: string, limit: number) => Math.max(limit - (anon.get(key) ?? 0), 0)),
    releaseQuotaAnon: vi.fn(async (key: string) => {
      anon.set(key, Math.max((anon.get(key) ?? 0) - 1, 0));
    }),
  };
});

afterEach(() => vi.restoreAllMocks());

describe('/api/send-email - flujo completo', () => {
  it('envía el correo con remitente, destinatario y PDF adjunto', async () => {
    const result = await send(
      request({ body: { ...body, attachment: { filename: 'Ana - Certificado.pdf', base64: PDF_BASE64 } } })
    );

    expect(result).toEqual({ status: 200, json: { ok: true, messageId: '<id-1@gmail.com>', remainingQuota: 599, limit: 600 } });
    expect(createTransport).toHaveBeenCalledWith({ service: 'gmail', auth: { user: 'app@gmail.com', pass: 'clave-de-app' } });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail).toMatchObject({
      from: { name: 'Equipo UNI', address: 'app@gmail.com' },
      to: 'ana@uni.pe',
      subject: 'Tu certificado',
      html: '<p>Hola Ana</p>',
    });
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments[0]).toMatchObject({ filename: 'Ana - Certificado.pdf', contentType: 'application/pdf' });
    expect(mail.attachments[0].content.toString('latin1')).toBe('%PDF-1.7\n%certificado');
  });

  it('sin adjunto no manda la lista de adjuntos y usa el remitente por defecto', async () => {
    await send(request({ body: { to: 'ana@uni.pe', subject: 'Hola', html: '<p>x</p>' } }));
    const mail = sendMail.mock.calls[0][0];
    expect(mail.attachments).toBeUndefined();
    expect(mail.from.name).toBe('Equipo de capacitación');
  });

  it('acepta el cuerpo en "htmlBody" (clientes anteriores)', async () => {
    await send(request({ body: { to: 'ana@uni.pe', subject: 'Hola', htmlBody: '<p>viejo</p>' } }));
    expect(sendMail.mock.calls[0][0].html).toBe('<p>viejo</p>');
  });

  it('solo acepta POST', async () => {
    const result = await send(request({ method: 'GET' }));
    expect(result.status).toBe(405);
    expect(result.headers).toEqual({ Allow: 'POST' });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('rechaza otros orígenes, peticiones sin Origin y localhost en producción', async () => {
    for (const origin of ['https://evil.example', undefined, 'http://localhost:5173', `https://${HOST}.evil.example`]) {
      expect((await send(request({ origin }))).status).toBe(403);
    }
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('acepta localhost en desarrollo y los orígenes de ALLOWED_ORIGINS', async () => {
    const dev = request({ origin: 'http://localhost:5173', host: 'localhost:5173' });
    dev.env.production = false;
    expect((await send(dev)).status).toBe(200);

    const custom = request({ origin: 'https://certificados.uni.pe' });
    custom.env.allowedOrigins = 'https://otro.pe, https://certificados.uni.pe';
    expect((await send(custom)).status).toBe(200);
  });

  it('avisa que no está configurado si faltan las credenciales, sin decir cuáles', async () => {
    const base = request().env;
    for (const env of [
      { ...base, user: undefined },
      { ...base, pass: '' },
      { ...base, supabase: undefined },
      { ...base, supabase: { url: 'https://proyecto.supabase.co', secretKey: ' ' } },
    ]) {
      const result = await send(request({ env }));
      expect(result).toEqual({ status: 503, json: { ok: false, error: 'El servicio de correo no está configurado.' } });
    }
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('rechaza con 400 las peticiones inválidas antes de tocar Gmail', async () => {
    const invalid = [
      null,
      'texto',
      {},
      { ...body, to: 'a@uni.pe, b@uni.pe' },
      { ...body, subject: 'Hola\r\nBcc: otro@x.com' },
      { ...body, subject: 'x'.repeat(201) },
      { ...body, html: '   ' },
      { ...body, html: 'x'.repeat(100_001) },
      { ...body, attachment: { filename: 'virus.exe', base64: PDF_BASE64 } },
      { ...body, attachment: { filename: 'a.pdf', base64: Buffer.from('MZ no es pdf').toString('base64') } },
      { ...body, attachment: { filename: 'a.pdf', base64: 'A'.repeat(4 * 1024 * 1024 + 8) } },
      { ...body, attachment: 'no es un objeto' },
    ];
    for (const invalidBody of invalid) {
      const result = await send(request({ body: invalidBody }));
      expect(result.status).toBe(400);
      expect(result.json.ok).toBe(false);
      expect(typeof result.json.error).toBe('string');
    }
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('acepta un adjunto en el límite de 3 MB', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(3 * 1024 * 1024 - 5, 0x20)]);
    const result = await send(
      request({ body: { ...body, attachment: { filename: 'grande.pdf', base64: pdf.toString('base64') } } })
    );
    expect(result.status).toBe(200);
    expect(sendMail.mock.calls[0][0].attachments[0].content).toHaveLength(3 * 1024 * 1024);
  });

  it('si Gmail falla responde 502 con un mensaje genérico y deja el detalle solo en los logs', async () => {
    sendMail.mockRejectedValue(new Error('535-5.7.8 Username and Password not accepted for app@gmail.com'));
    const result = await send(request());
    expect(result.status).toBe(502);
    expect(JSON.stringify(result.json)).not.toMatch(/535|Password|app@gmail\.com/);
    expect(console.error).toHaveBeenCalled();
  });

  it('corta con 429 y Retry-After al pasar de 60 envíos por minuto desde la misma IP', async () => {
    const ip = '203.0.113.7';
    for (let i = 0; i < 60; i++) {
      expect((await send(request({ ip }))).status).toBe(200);
    }
    const blocked = await send(request({ ip }));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers?.['Retry-After'])).toBeGreaterThan(0);
    expect(Number(blocked.headers?.['Retry-After'])).toBeLessThanOrEqual(60);
    expect(sendMail).toHaveBeenCalledTimes(60);

    // Otra IP no se ve afectada
    expect((await send(request())).status).toBe(200);
  });
});

describe('/api/send-email - cuentas y cupo por usuario', () => {
  it('con un token de sesión inválido o vencido responde 401 sin tocar Gmail', async () => {
    const result = await send(request({ authorization: 'Bearer otro-token' }));
    expect(result.status).toBe(401);
    expect(result.json.ok).toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
    expect(supabase.consumeQuota).not.toHaveBeenCalled();
  });

  it('sin sesión envía igual, con un cupo por conexión guardado como hash de la IP', async () => {
    for (const authorization of [undefined, '', 'Bearer ']) {
      expect((await send(request({ authorization, ip: '10.1.1.1' }))).status).toBe(200);
    }
    const other = await send(request({ authorization: undefined, ip: '10.1.1.2' }));
    expect(other.json.remainingQuota).toBe(599);
    expect(supabase.consumeQuota).not.toHaveBeenCalled();
    const keys = (supabase.consumeQuotaAnon as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as string);
    expect(new Set(keys).size).toBe(2);
    expect(keys.every((k) => /^ip:[0-9a-f]{32}$/.test(k) && !k.includes('10.1.1'))).toBe(true);
    expect(anon.get(keys[0])).toBe(3);
  });

  it('sin sesión, al llegar al límite diario responde 429 y si Gmail falla devuelve el cupo', async () => {
    const input = request({ authorization: undefined, ip: '10.2.0.1' });
    input.env.dailyLimitPerUser = 1;
    expect((await send(input)).status).toBe(200);
    expect((await send(input)).status).toBe(429);
    sendMail.mockRejectedValue(new Error('timeout'));
    const fresh = request({ authorization: undefined, ip: '10.2.0.2' });
    expect((await send(fresh)).status).toBe(502);
    expect([...anon.values()]).toEqual([1, 0]);
  });

  it('cuenta el cupo del usuario y avisa cuántos quedan', async () => {
    const first = await send(request());
    const second = await send(request());
    expect(first.json.remainingQuota).toBe(599);
    expect(second.json.remainingQuota).toBe(598);
    expect(supabase.consumeQuota).toHaveBeenCalledWith('user-1', 600);
  });

  it('al llegar al límite diario responde 429 y avisa que continúe mañana', async () => {
    const input = request();
    input.env.dailyLimitPerUser = 2;
    expect((await send({ ...input, ip: '10.9.0.1' })).status).toBe(200);
    expect((await send({ ...input, ip: '10.9.0.2' })).status).toBe(200);
    const blocked = await send({ ...input, ip: '10.9.0.3' });
    expect(blocked.status).toBe(429);
    expect(blocked.json.remainingQuota).toBe(0);
    expect(String(blocked.json.error)).toMatch(/Continúa mañana/);
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('si Gmail falla devuelve el cupo reservado', async () => {
    sendMail.mockRejectedValue(new Error('timeout'));
    expect((await send(request())).status).toBe(502);
    expect(quota).toEqual({ used: 0, released: 1 });
  });

  it('una petición inválida no gasta cupo', async () => {
    expect((await send(request({ body: { ...body, to: 'no-es-correo' } }))).status).toBe(400);
    expect(supabase.consumeQuota).not.toHaveBeenCalled();
  });

  it('si Supabase no responde, 503 sin enviar', async () => {
    supabase.getUser = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect((await send(request())).status).toBe(503);
    supabase.getUser = vi.fn(async () => ({ id: 'user-1' }));
    supabase.consumeQuota = vi.fn(async () => {
      throw new Error('500');
    });
    expect((await send(request())).status).toBe(503);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('la consulta de cupo dice cuántos quedan sin gastar ninguno', async () => {
    await send(request());
    const result = await send(request({ body: { action: 'quota' } }));
    expect(result).toEqual({ status: 200, json: { ok: true, limit: 600, remainingQuota: 599 } });
    expect(supabase.consumeQuota).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
    // Sin sesión responde el cupo de la conexión
    expect(await send(request({ body: { action: 'quota' }, authorization: undefined, ip: '10.3.0.1' }))).toEqual({
      status: 200,
      json: { ok: true, limit: 600, remainingQuota: 600 },
    });
  });
});

describe('/api/send-email - imagen dentro del mensaje', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

  it('la incrusta con el cid que usa el HTML y deduce el tipo de los bytes', async () => {
    const res = await send(
      request({
        body: {
          ...body,
          html: '<img src="cid:imagen@uniautomate" /><p>Hola</p>',
          inlineImage: { filename: 'afiche.jpg', base64: PNG.toString('base64') },
        },
      })
    );
    expect(res.status).toBe(200);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments[0]).toMatchObject({ filename: 'afiche.png', contentType: 'image/png', cid: 'imagen@uniautomate' });
    expect(Buffer.compare(mail.attachments[0].content, PNG)).toBe(0);
  });

  it('rechaza lo que no es imagen o pasa de 1 MB, sin gastar cupo', async () => {
    for (const inlineImage of [
      { filename: 'x.png', base64: Buffer.from('<svg onload=alert(1)>').toString('base64') },
      { filename: 'x.png', base64: 'A'.repeat(2 * 1024 * 1024) },
    ]) {
      const res = await send(request({ body: { ...body, inlineImage } }));
      expect(res.status).toBe(400);
    }
    expect(sendMail).not.toHaveBeenCalled();
    expect(quota.used).toBe(0);
  });
});
