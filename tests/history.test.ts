import { describe, it, expect } from 'vitest';
import {
  batchTitle,
  BatchRow,
  buildCertificateRows,
  buildEmailUpdates,
  buildMailRows,
  buildResultsSheet,
  HISTORY_LIMITS,
  storageFileName,
} from '../src/domain/history';
import { EmailDeliveryRecord, Recipient } from '../src/domain/types';

function person(id: string, rowNumber: number, overrides: Partial<Recipient> = {}): Recipient {
  return { id, rowNumber, name: `Persona ${rowNumber}`, email: `p${rowNumber}@uni.pe`, extra: {}, issues: [], ...overrides };
}

describe('buildCertificateRows', () => {
  const recipients = [
    person('a', 1),
    person('b', 2, { issues: [{ severity: 'error', code: 'EMPTY_NAME', message: 'Falta el nombre' }] }),
    person('c', 3),
    person('d', 4, { issues: [{ severity: 'warning', code: 'NAME_TOO_LONG', message: 'Nombre largo' }] }),
  ];

  it('marca generados, omitidos por errores y fallidos con su motivo', () => {
    const rows = buildCertificateRows(recipients, {
      generated: ['a', 'd'],
      failed: { c: 'Fuente sin glifos' },
      driveFileIds: { a: 'drive-a', c: 'drive-c' },
    });
    expect(rows.map((r) => [r.recipient_key, r.certificate_status, r.certificate_note, r.drive_file_id])).toEqual([
      ['a', 'generated', null, 'drive-a'],
      ['b', 'skipped', 'Falta el nombre', null],
      ['c', 'failed', 'Fuente sin glifos', null],
      ['d', 'generated', null, null],
    ]);
  });

  it('una fila sin resultado (generación cancelada) queda como fallida con explicación', () => {
    const [row] = buildCertificateRows([person('x', 9)], { generated: [] });
    expect(row.certificate_status).toBe('failed');
    expect(row.certificate_note).toMatch(/cancel/);
  });

  it('respeta los límites de largo de la base de datos y deja vacíos como null', () => {
    const [row] = buildCertificateRows([person('k'.repeat(300), 1, { name: 'N'.repeat(1000), email: '  ' })], {
      generated: ['k'.repeat(300)],
    });
    expect(row.recipient_key).toHaveLength(HISTORY_LIMITS.key);
    expect(row.name).toHaveLength(HISTORY_LIMITS.name);
    expect(row.email).toBeNull();
  });
});

describe('buildMailRows', () => {
  it('no tiene certificado', () => {
    expect(buildMailRows([person('a', 1)])[0]).toMatchObject({ certificate_status: 'not_applicable', drive_file_id: null });
  });
});

describe('buildEmailUpdates', () => {
  it('traduce el estado de cada envío y solo guarda el error si falló', () => {
    const recipients = [person('a', 1), person('b', 2), person('c', 3), person('d', 4)];
    const records: EmailDeliveryRecord[] = [
      { recipientId: 'a', name: 'A', email: 'p1@uni.pe', status: 'sent', sentAt: '2026-11-17T10:00:00Z' },
      { recipientId: 'b', name: 'B', email: 'p2@uni.pe', status: 'error', errorMessage: 'Buzón lleno', sentAt: '2026-11-17T10:00:01Z' },
      { recipientId: 'c', name: 'C', email: 'p3@uni.pe', status: 'sending' },
      { recipientId: 'd', name: 'D', email: 'p4@uni.pe', status: 'pending' },
    ];
    const updates = buildEmailUpdates(recipients, records);
    expect(updates.map((u) => [u.recipient_key, u.row_number, u.email_status, u.email_note, u.email_sent_at])).toEqual([
      ['a', 1, 'sent', null, '2026-11-17T10:00:00Z'],
      ['b', 2, 'failed', 'Buzón lleno', null],
      ['c', 3, 'unconfirmed', null, null],
      ['d', 4, 'not_sent', null, null],
    ]);
  });

  it('todas las filas tienen las mismas columnas (PostgREST lo exige al guardar en bloque)', () => {
    const updates = buildEmailUpdates([person('a', 1)], [
      { recipientId: 'a', name: 'A', email: 'a@x.pe', status: 'sent' },
      { recipientId: 'zz', name: 'Z', email: 'z@x.pe', status: 'error' },
    ]);
    expect(Object.keys(updates[0]).sort()).toEqual(Object.keys(updates[1]).sort());
    expect(updates.every((u) => Object.values(u).every((v) => v !== undefined))).toBe(true);
  });
});

describe('batchTitle y storageFileName', () => {
  it('arma el título con el tipo, la fuente sin extensión y la fecha', () => {
    const title = batchTitle('certificates', 'Diploma Taller.pdf', new Date(2026, 10, 17));
    expect(title).toMatch(/^Certificados · Diploma Taller · 17/);
    expect(batchTitle('mail', undefined, new Date(2026, 10, 17))).toMatch(/^Correos · 17/);
  });

  it('nombre seguro para Storage: sin tildes, carpetas ni caracteres raros', () => {
    expect(storageFileName('Inscritos Año 2026 (final).xlsx')).toBe('Inscritos-Ano-2026-final.xlsx');
    expect(storageFileName('../../secreto.csv')).toBe('secreto.csv');
    expect(storageFileName('???.TXT')).toBe('lista.txt');
  });
});

describe('buildResultsSheet', () => {
  const rows: BatchRow[] = [
    {
      batch_id: 'b', recipient_key: 'z', row_number: 2, name: 'Luis', email: 'l@x.pe',
      certificate_status: 'skipped', certificate_note: 'Falta el correo', drive_file_id: null,
      email_status: 'not_sent', email_note: null, email_sent_at: null,
    },
    {
      batch_id: 'b', recipient_key: 'y', row_number: 1, name: '=HYPERLINK("x")', email: 'a@x.pe',
      certificate_status: 'generated', certificate_note: null, drive_file_id: 'F1',
      email_status: 'sent', email_note: null, email_sent_at: '2026-11-17T15:00:00Z',
    },
  ];

  it('ordena por fila y explica cada estado en español', () => {
    const sheet = buildResultsSheet('certificates', rows, (id) => `https://drive/${id}`);
    expect(sheet.map((r) => r.Fila)).toEqual([1, 2]);
    expect(sheet[0]).toMatchObject({ Certificado: 'Generado', 'Enlace en Drive': 'https://drive/F1', 'Correo enviado': 'Enviado' });
    expect(sheet[1]).toMatchObject({ Certificado: 'No generado', Motivo: 'Falta el correo', 'Correo enviado': 'No enviado' });
    // El texto se guarda como texto: SheetJS no lo convierte en fórmula
    expect(sheet[0].Nombre).toBe('=HYPERLINK("x")');
  });

  it('un lote de correos no lleva columnas de certificado', () => {
    const [row] = buildResultsSheet('mail', rows, (id) => id);
    expect(row).not.toHaveProperty('Certificado');
    expect(row).not.toHaveProperty('Enlace en Drive');
  });
});
