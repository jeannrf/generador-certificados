import { test, expect, Page, Route } from '@playwright/test';
import { chooseUniautomateSender, mockSupabase, signIn, SupabaseCalls } from './supabaseMock';

/**
 * Envío de correos de punta a punta en el servicio "Correos" (sin PDF, para que sea rápido).
 * /api/send-email se simula: cada petición queda registrada para verificar qué saldría hacia Gmail.
 */

interface SentEmail {
  to: string;
  subject: string;
  html: string;
  senderName: string;
  authorization?: string;
  inlineImage?: { filename: string; base64: string };
}

// Encabezados y datos con caracteres que antes rompían la interpolación o el HTML del correo
const CONTACTS = [
  'Nombre,Correo,C++,Nota (final',
  'Ana <Pérez>,ana@uni.pe,Avanzado,18',
  'Luis Soto,luis@uni.pe,Básico,US$& 15',
  "Sofía O'Connor,sofia@uni.pe,Intermedio,20",
].join('\n');

async function mockSendEmail(page: Page, respond: (email: SentEmail) => { status: number; body: unknown }) {
  const sent: SentEmail[] = [];
  await page.unroute('**/api/send-email');
  await page.route('**/api/send-email', (route: Route) => {
    const email = { ...(route.request().postDataJSON() as SentEmail), authorization: route.request().headers().authorization };
    // Consulta de cupo (no envía nada)
    if ((email as unknown as { action?: string }).action === 'quota') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, limit: 600, remainingQuota: 597 }) });
    }
    sent.push(email);
    const { status, body } = respond(email);
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return sent;
}

async function loadContacts(page: Page, csv = CONTACTS) {
  await page.goto('/#correos');
  await expect(page.getByRole('heading', { name: 'Carga tus contactos' })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({ name: 'contactos.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByText('personas en la lista')).toBeVisible({ timeout: 10000 });
}

async function writeMessage(page: Page, { chooseSender = true } = {}) {
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Redacta y envía tus correos' })).toBeVisible();
  await page.getByLabel('Asunto', { exact: true }).fill('[{C++}] Hola {nombre}');
  await page.locator('#email-body').fill('Hola {nombre},\n\nTu nota en {C++} es {Nota (final}.');
  if (chooseSender) await chooseUniautomateSender(page);
}

async function confirmSend(page: Page, people: number) {
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: `Enviar a ${people} ${people === 1 ? 'persona' : 'personas'}` }).click();
  await expect(dialog).toHaveCount(0);
}

test.describe('Envío de correos', () => {
  // Enviar exige iniciar sesión: cada prueba empieza con una sesión simulada
  let supabase: SupabaseCalls;
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    supabase = await mockSupabase(page);
  });

  test('envía una prueba y luego un correo propio a cada persona de la lista', async ({ page }) => {
    const sent = await mockSendEmail(page, () => ({ status: 200, body: { ok: true } }));
    await loadContacts(page);
    await writeMessage(page);

    // Con la cuenta de Uniautomate se ve el cupo de hoy que informa el servidor
    await expect(page.getByText(/Hoy te quedan\s*597\s*de\s*600 correos/)).toBeVisible();

    // La prueba llega al correo indicado con los datos de la primera persona
    await page.getByPlaceholder('tu.correo@ejemplo.com').fill('organizador@uni.pe');
    await page.getByRole('button', { name: 'Enviar prueba' }).click();
    await expect(page.getByText('Prueba enviada a organizador@uni.pe')).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('organizador@uni.pe');
    expect(sent[0].subject).toBe('[Avanzado] Hola Ana <Pérez>');

    await page.getByRole('button', { name: 'Revisar y enviar a 3 personas' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByText('Ya te enviaste una prueba a organizador@uni.pe.')).toBeVisible();
    await expect(dialog.getByText('[Avanzado] Hola Ana <Pérez>')).toBeVisible();
    await expect(dialog.getByText('Tu nota en Avanzado es 18.')).toBeVisible();
    await confirmSend(page, 3);

    await expect(page.getByRole('heading', { name: '¡Envío completado!' })).toBeVisible({ timeout: 20000 });
    await expect(page.getByText('3 de 3 enviados')).toBeVisible();

    const mass = sent.slice(1);
    expect(mass.map((m) => m.to)).toEqual(['ana@uni.pe', 'luis@uni.pe', 'sofia@uni.pe']);
    expect(mass.map((m) => m.subject)).toEqual([
      '[Avanzado] Hola Ana <Pérez>',
      '[Básico] Hola Luis Soto',
      "[Intermedio] Hola Sofía O'Connor",
    ]);
    // En el HTML los datos de la lista van escapados; en el asunto (texto) van tal cual
    expect(mass[0].html).toContain('Hola Ana &lt;Pérez&gt;,');
    expect(mass[0].html).not.toContain('<Pérez>');
    expect(mass[1].html).toContain('Tu nota en Básico es US$&amp; 15.');
    expect(mass[2].html).toContain('Hola Sofía O&#039;Connor,');
    // La prueba y el envío real llevan el mismo cuerpo para la misma persona
    expect(sent[0].html).toBe(mass[0].html);
    // Cada petición lleva la sesión: el servidor solo envía para personas con cuenta
    expect(sent.every((m) => /^Bearer .+/.test(m.authorization ?? ''))).toBe(true);

    // El envío queda en el historial: lote de correos, la lista original y el estado de cada persona
    await expect.poll(() => supabase.rows.filter((r) => r.email_status === 'sent').length, { timeout: 10000 }).toBe(3);
    expect(supabase.batches).toEqual([expect.objectContaining({ kind: 'mail', list_file_name: 'contactos.csv' })]);
    expect(supabase.uploads).toEqual([expect.stringMatching(/\/batch-1\/contactos\.csv$/)]);
    expect(supabase.batchUpdates).toContainEqual(expect.objectContaining({ email_sender: 'app' }));
  });

  test('añade una imagen dentro del mensaje y la envía con cada correo', async ({ page }) => {
    const PNG_B64 =
      'iVBORw0KGgoAAAANSUhEUgAAACgAAAAUCAIAAABwJOjsAAAAJElEQVR4nGNQaCgfEMQwavGoxaMWj1o8avGoxaMWj1o8ciwGAOO8aA7VJr3uAAAAAElFTkSuQmCC';
    const sent = await mockSendEmail(page, () => ({ status: 200, body: { ok: true } }));
    await loadContacts(page);
    await writeMessage(page);

    await page
      .locator('input[type="file"][accept*="image/png"]')
      .setInputFiles({ name: 'afiche.png', mimeType: 'image/png', buffer: Buffer.from(PNG_B64, 'base64') });
    await expect(page.getByText('afiche.png')).toBeVisible();
    await expect(page.getByText('40 × 20 px')).toBeVisible();
    await page.getByRole('radio', { name: 'Debajo del texto' }).click();

    await page.getByRole('button', { name: 'Vista previa' }).click();
    await expect(page.locator('img[src^="data:image/png;base64,"]')).toHaveCount(2);

    await page.getByPlaceholder('tu.correo@ejemplo.com').fill('organizador@uni.pe');
    await page.getByRole('button', { name: 'Enviar prueba' }).click();
    await expect(page.getByText('Prueba enviada a organizador@uni.pe')).toBeVisible();

    await page.getByRole('button', { name: 'Revisar y enviar a 3 personas' }).click();
    await expect(page.getByRole('alertdialog').getByText('afiche.png · debajo del texto')).toBeVisible();
    await confirmSend(page, 3);
    await expect(page.getByRole('heading', { name: '¡Envío completado!' })).toBeVisible({ timeout: 20000 });

    expect(sent).toHaveLength(4);
    for (const mail of sent) {
      expect(mail.inlineImage).toEqual({ filename: 'afiche.png', base64: PNG_B64 });
      // La imagen va debajo del texto y apunta al cid que incrusta el servidor
      expect(mail.html.indexOf('cid:imagen@uniautomate')).toBeGreaterThan(mail.html.indexOf('Hola'));
    }

  });

  test('reintenta el que falla, lo deja como fallido y tras recargar envía solo a quien falta', async ({ page }) => {
    let sent = await mockSendEmail(page, (email) =>
      email.to === 'luis@uni.pe'
        ? { status: 502, body: { ok: false, error: 'Gmail no aceptó el correo. Intenta de nuevo en unos minutos.' } }
        : { status: 200, body: { ok: true } }
    );
    await loadContacts(page);
    await writeMessage(page);

    await page.getByRole('button', { name: 'Revisar y enviar a 3 personas' }).click();
    await expect(page.getByRole('alertdialog').getByText('Aún no te enviaste una prueba con este mensaje.')).toBeVisible();
    await confirmSend(page, 3);

    await expect(page.getByRole('heading', { name: 'Envío incompleto' })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText('2 de 3 enviados')).toBeVisible();
    // Un fallo se reintenta una vez antes de darlo por fallido; los demás no se repiten
    expect(sent.map((m) => m.to)).toEqual(['ana@uni.pe', 'luis@uni.pe', 'luis@uni.pe', 'sofia@uni.pe']);
    const failedRow = page.getByRole('row').filter({ hasText: 'luis@uni.pe' });
    await expect(failedRow).toContainText('Falló');
    await expect(failedRow).toContainText('Gmail no aceptó el correo');

    // Recargar: la lista ya no está, pero el envío guardado permite seguir donde quedó
    page.on('dialog', (dialog) => dialog.accept());
    await page.reload();
    sent = await mockSendEmail(page, () => ({ status: 200, body: { ok: true } }));
    await expect(page.getByText('Tienes un envío guardado')).toBeVisible();
    await expect(page.getByText('2 de 3 enviados, faltan 1')).toBeVisible();
    await page.getByRole('button', { name: 'Ver envío' }).click();
    await expect(page.getByText('Recuperamos tu envío anterior')).toBeVisible();

    await page.getByRole('button', { name: 'Enviar a los 1 que faltan' }).click();
    await expect(page.getByRole('alertdialog').getByRole('heading', { name: '¿Enviar a 1 persona?' })).toBeVisible();
    await confirmSend(page, 1);

    await expect(page.getByRole('heading', { name: '¡Envío completado!' })).toBeVisible({ timeout: 20000 });
    await expect(page.getByText('3 de 3 enviados')).toBeVisible();
    // Nadie que ya lo recibió vuelve a recibirlo
    expect(sent.map((m) => m.to)).toEqual(['luis@uni.pe']);
    expect(sent[0].subject).toBe('[Básico] Hola Luis Soto');
  });

  test('no envía a las filas sin correo o con correo inválido', async ({ page }) => {
    const sent = await mockSendEmail(page, () => ({ status: 200, body: { ok: true } }));
    await loadContacts(
      page,
      ['Nombre,Correo', 'Ana Pérez,ana@uni.pe', 'Sin Correo,', 'Correo Malo,no-es-correo', 'Dos Correos,a@uni.pe;b@uni.pe'].join('\n')
    );
    await page.getByRole('button', { name: 'Continuar', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Redacta y envía tus correos' })).toBeVisible();

    await chooseUniautomateSender(page);
    await page.getByRole('button', { name: 'Revisar y enviar a 1 persona' }).click();
    await confirmSend(page, 1);
    await expect(page.getByRole('heading', { name: '¡Envío completado!' })).toBeVisible({ timeout: 20000 });
    expect(sent.map((m) => m.to)).toEqual(['ana@uni.pe']);
  });
});

test.describe('Envío de correos sin sesión', () => {
  test('sin cuenta se envía con la cuenta de Uniautomate, sin pedir iniciar sesión', async ({ page }) => {
    await mockSupabase(page);
    const sent = await mockSendEmail(page, () => ({ status: 200, body: { ok: true, remainingQuota: 599, limit: 600 } }));
    await loadContacts(page);
    await writeMessage(page, { chooseSender: false });
    await expect(page.getByRole('heading', { name: 'Inicia sesión para enviar' })).toHaveCount(0);
    await expect(page.getByText('Cuenta de envío')).toBeVisible();
    await expect(page.getByRole('radio', { name: /Desde la cuenta de Uniautomate/ })).toBeChecked();
    await expect(page.getByRole('radio', { name: /Desde tu cuenta de Gmail/ })).toHaveCount(0);
    await page.getByRole('button', { name: /^Revisar y enviar a \d+ personas?$/ }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: /^Enviar a \d+ personas?$/ }).click();
    await expect(page.getByRole('heading', { name: '¡Envío completado!' })).toBeVisible({ timeout: 20000 });
    expect(sent.length).toBeGreaterThan(0);
  });
});
