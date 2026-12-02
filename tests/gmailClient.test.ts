import { describe, it, expect, vi } from 'vitest';
import { buildMimeMessage, createGmailSender, encodeHeaderText } from '../src/infra/email/gmailClient';

const fromB64 = (text: string) => Buffer.from(text.replace(/\r\n/g, ''), 'base64');

describe('encodeHeaderText', () => {
  it('deja el ASCII simple y codifica tildes en UTF-8 (RFC 2047)', () => {
    expect(encodeHeaderText('Tu certificado')).toBe('Tu certificado');
    const encoded = encodeHeaderText('Certificado — María Peña');
    expect(encoded).toMatch(/^=\?UTF-8\?B\?.+\?=$/);
    expect(fromB64(encoded.slice(10, -2)).toString('utf8')).toBe('Certificado — María Peña');
  });

  it('quita saltos de línea para que no se inyecten cabeceras', () => {
    expect(encodeHeaderText('Hola\r\nBcc: otro@x.com')).toBe('Hola Bcc: otro@x.com');
  });
});

describe('buildMimeMessage', () => {
  const base = {
    from: { name: 'Equipo de Capacitación', email: 'org@uni.pe' },
    to: 'ana@uni.pe',
    subject: 'Tu certificado, Ana',
    html: '<p>Hola Ana, ¡felicidades!</p>',
  };

  it('sin adjunto: cabeceras y HTML en base64', () => {
    const mime = buildMimeMessage(base);
    const [head, bodyText] = mime.split('\r\n\r\n');
    expect(head).toContain('To: ana@uni.pe');
    expect(head).toContain('Subject: Tu certificado, Ana');
    expect(head).toMatch(/^From: =\?UTF-8\?B\?.+\?= <org@uni\.pe>/);
    expect(head).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(fromB64(bodyText).toString('utf8')).toBe(base.html);
  });

  it('con adjunto: multipart con el PDF intacto y nombre con tildes', () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, ...new Array(200).fill(0x20)]);
    const mime = buildMimeMessage(
      { ...base, from: { name: 'Equipo UNI', email: 'org@uni.pe' }, attachment: { filename: 'José - Certificado.pdf', bytes: pdf } },
      () => 'LIMITE'
    );
    expect(mime).toContain('From: "Equipo UNI" <org@uni.pe>');
    expect(mime).toContain('Content-Type: multipart/mixed; boundary="LIMITE"');
    expect(mime).toContain("filename*=UTF-8''Jos%C3%A9%20-%20Certificado.pdf");
    expect(mime.trimEnd().endsWith('--LIMITE--')).toBe(true);

    const pdfPart = mime.split('--LIMITE')[2];
    const pdfB64 = pdfPart.split('\r\n\r\n')[1];
    expect(pdfB64.split('\r\n').every((line) => line.length <= 76)).toBe(true);
    expect(new Uint8Array(fromB64(pdfB64))).toEqual(pdf);
  });

  it('con imagen: multipart/related con el Content-ID que usa el HTML', () => {
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
    const mime = buildMimeMessage(
      { ...base, inlineImage: { filename: 'afiche.png', mimeType: 'image/png', base64: pngB64, cid: 'imagen@uniautomate' } },
      () => 'LIMITE'
    );
    expect(mime).toContain('Content-Type: multipart/related; boundary="rel_LIMITE"');
    expect(mime).not.toContain('multipart/mixed');
    expect(mime).toContain('Content-ID: <imagen@uniautomate>');
    expect(mime).toContain('Content-Disposition: inline; filename="afiche.png"');
    expect(mime).toContain('--rel_LIMITE--');
  });

  it('con imagen y PDF: related (HTML + imagen) dentro de mixed', () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const mime = buildMimeMessage(
      {
        ...base,
        attachment: { filename: 'c.pdf', bytes: pdf },
        inlineImage: { filename: 'a.gif', mimeType: 'image/gif', base64: 'R0lGODlh', cid: 'imagen@uniautomate' },
      },
      () => 'LIMITE'
    );
    const mixedAt = mime.indexOf('multipart/mixed');
    const relatedAt = mime.indexOf('multipart/related');
    expect(mixedAt).toBeGreaterThan(-1);
    expect(relatedAt).toBeGreaterThan(mixedAt);
    expect(mime.indexOf('--rel_LIMITE--')).toBeLessThan(mime.indexOf('application/pdf'));
  });

  it('rechaza tipos de imagen que no son PNG, JPG o GIF', () => {
    expect(() =>
      buildMimeMessage({
        ...base,
        inlineImage: { filename: 'x.svg', mimeType: 'image/svg+xml\r\nBcc: x@y.pe', base64: 'AA==', cid: 'c' },
      })
    ).toThrow();
  });

  it('rechaza más de un destinatario o saltos de línea en el destinatario', () => {
    expect(() => buildMimeMessage({ ...base, to: 'a@x.pe, b@x.pe' })).toThrow();
    expect(() => buildMimeMessage({ ...base, to: 'a@x.pe\r\nBcc: c@x.pe' })).toThrow();
  });
});

describe('createGmailSender', () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('envía el mensaje crudo a la API de Gmail con el token', async () => {
    const fetchImpl = vi.fn(async () => json(200, { id: 'm1' }));
    const sender = createGmailSender({ getToken: async () => 'tok', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await sender.send('MIME')).toEqual({ ok: true });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/gmail\.googleapis\.com\/upload\/gmail\/v1\/users\/me\/messages\/send\?uploadType=media$/);
    expect(init.headers).toMatchObject({ Authorization: 'Bearer tok', 'Content-Type': 'message/rfc822' });
    expect(init.body).toBe('MIME');
  });

  it('explica los errores de Gmail y renueva el token tras un 401', async () => {
    const onUnauthorized = vi.fn();
    const responses = [
      json(401, {}),
      json(403, { error: { message: 'Daily user sending limit exceeded.' } }),
      json(429, { error: { errors: [{ reason: 'rateLimitExceeded' }] } }),
      json(403, { error: { message: 'Access blocked' } }),
    ];
    const fetchImpl = vi.fn(async () => responses.shift()!);
    const sender = createGmailSender({ getToken: async () => 't', onUnauthorized, fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(await sender.send('x')).toMatchObject({ ok: false, error: expect.stringMatching(/expiró/) });
    expect(onUnauthorized).toHaveBeenCalled();
    expect(await sender.send('x')).toMatchObject({ error: expect.stringMatching(/límite diario/) });
    expect(await sender.send('x')).toMatchObject({ error: expect.stringMatching(/despacio/) });
    expect(await sender.send('x')).toMatchObject({ error: expect.stringMatching(/institucional/) });
  });

  it('lee el correo de la cuenta conectada', async () => {
    const fetchImpl = vi.fn(async () => json(200, { email: 'jefa@instituto.edu.pe' }));
    const sender = createGmailSender({ getToken: async () => 't', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await sender.getAccountEmail()).toBe('jefa@instituto.edu.pe');
  });
});
