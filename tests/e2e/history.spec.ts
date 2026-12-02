import { test, expect, Page } from '@playwright/test';
import path from 'path';
import { mockSupabase, signIn } from './supabaseMock';

/** Plantilla + lista de 10 personas hasta el paso 5 */
async function reachGeneration(page: Page) {
  await page.goto('/#certificados');
  await page.locator('input[type="file"]').first().setInputFiles(path.resolve(process.cwd(), 'tests/fixtures/page1.jpg'));
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByText('Ubica los datos en tu diseño')).toBeVisible();
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles(path.resolve(process.cwd(), 'tests/fixtures/destinatarios.csv'));
  await expect(page.getByText('personas en la lista')).toBeVisible({ timeout: 10000 });
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByText('Revisa los nombres')).toBeVisible();
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
}

test('con sesión, al generar se guarda el lote con la lista y el resultado de cada persona', async ({ page }) => {
  await signIn(page);
  const supabase = await mockSupabase(page);
  await reachGeneration(page);

  await page.getByRole('button', { name: /^Generar 10 certificados$/ }).click();
  await expect(page.getByRole('heading', { name: '10 certificados generados' })).toBeVisible({ timeout: 30000 });

  const historyRow = page.getByRole('row').filter({ hasText: 'Tu historial' });
  await expect(historyRow).toContainText('Guardado', { timeout: 10000 });

  expect(supabase.batches).toEqual([
    expect.objectContaining({ kind: 'certificates', template_name: 'page1.jpg', list_file_name: 'destinatarios.csv' }),
  ]);
  expect(supabase.uploads).toEqual([expect.stringMatching(/\/batch-1\/destinatarios\.csv$/)]);
  expect(supabase.rows).toHaveLength(10);
  expect(supabase.rows.every((r) => r.certificate_status === 'generated')).toBe(true);
  // No se sube ningún PDF a Supabase: solo la lista
  expect(supabase.uploads.some((u) => u.endsWith('.pdf'))).toBe(false);
});

test('sin sesión el lote no se guarda, y al iniciar sesión se ofrece guardarlo', async ({ page }) => {
  const supabase = await mockSupabase(page);
  await reachGeneration(page);
  await page.getByRole('button', { name: /^Generar 10 certificados$/ }).click();
  await expect(page.getByRole('heading', { name: '10 certificados generados' })).toBeVisible({ timeout: 30000 });

  await expect(page.getByRole('row').filter({ hasText: 'Tu historial' })).toContainText('Sin guardar');
  expect(supabase.batches).toHaveLength(0);
});

test('la página de historial lista los lotes y muestra el detalle por persona', async ({ page }) => {
  await signIn(page);
  await mockSupabase(page, {
    summaries: [
      {
        id: 'b1',
        kind: 'certificates',
        title: 'Certificados · Taller de Excel · 10 nov 2026',
        template_name: 'Taller.pdf',
        list_file_name: 'inscritos.xlsx',
        list_file_path: 'u/b1/inscritos.xlsx',
        drive_folder_id: 'carpeta-1',
        drive_folder_name: 'Certificados Taller',
        drive_account: 'org@uni.pe',
        email_sender: 'app',
        email_subject: 'Tu certificado',
        created_at: '2026-11-10T15:00:00Z',
        updated_at: '2026-11-10T15:10:00Z',
        total_rows: 2,
        generated_count: 1,
        not_generated_count: 1,
        emails_sent: 1,
        emails_failed: 0,
      },
    ],
    rows: [
      {
        batch_id: 'b1', recipient_key: 'r1', row_number: 1, name: 'Ana Pérez', email: 'ana@uni.pe',
        certificate_status: 'generated', certificate_note: null, drive_file_id: 'pdf-1',
        email_status: 'sent', email_note: null, email_sent_at: '2026-11-10T15:05:00Z',
      },
      {
        batch_id: 'b1', recipient_key: 'r2', row_number: 2, name: 'Sin Correo', email: null,
        certificate_status: 'skipped', certificate_note: 'Falta el nombre', drive_file_id: null,
        email_status: 'not_sent', email_note: null, email_sent_at: null,
      },
    ],
  });

  await page.goto('/#historial');
  await expect(page.getByRole('heading', { name: 'Historial' })).toBeVisible();
  const row = page.getByRole('row').filter({ hasText: 'Taller de Excel' });
  await expect(row).toContainText('1 de 2');
  await expect(row).toContainText('1 sin generar');
  await expect(row).toContainText('1 enviado');
  await expect(row.getByRole('link', { name: /carpeta de Drive/ })).toHaveAttribute(
    'href',
    'https://drive.google.com/drive/folders/carpeta-1'
  );

  await row.getByRole('button', { name: /Taller de Excel/ }).first().click();
  await expect(page.getByText('Gmail de Uniautomate')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Ana Pérez' })).toContainText('Generado');
  await page.getByRole('button', { name: 'Sin certificado (1)' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Sin Correo' })).toContainText('Falta el nombre');
  await expect(page.getByRole('row').filter({ hasText: 'Ana Pérez' })).toHaveCount(0);

  // El Excel de resultados se arma en el navegador con lo guardado
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Excel de resultados' }).click();
  expect((await download).suggestedFilename()).toMatch(/resultados\.xlsx$/);
});

test('sin sesión, el historial pide iniciar sesión', async ({ page }) => {
  await mockSupabase(page);
  await page.goto('/#historial');
  await expect(page.getByText('Inicia sesión para ver los lotes')).toBeVisible();
});
