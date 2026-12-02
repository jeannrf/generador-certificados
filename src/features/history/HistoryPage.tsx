import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Download, ExternalLink, FileSpreadsheet, RefreshCw, Trash2 } from 'lucide-react';
import { useAuth } from '../auth/AuthProvider';
import { GoogleSignInButton } from '../auth/GoogleSignInButton';
import { Button } from '../../ui/Button';
import { Badge } from '../../ui/Badge';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { triggerDownload } from '../../infra/zipExporter';
import { driveFileUrl, driveFolderUrl } from '../../domain/drive';
import {
  APP_SENDER,
  BatchRow,
  BatchSummary,
  buildResultsSheet,
  CERTIFICATE_STATUS_LABEL,
  EMAIL_STATUS_LABEL,
} from '../../domain/history';

interface HistoryPageProps {
  onStart: (service: 'certificates' | 'mailer') => void;
}

const headCell = 'px-4 py-2 text-left text-xs font-semibold uppercase tracking-[0.08em] [font-stretch:80%] text-[#0F2E2B]';
const iconButton =
  'inline-flex h-8 w-8 items-center justify-center rounded-[6px] text-[#4B635F] hover:bg-[#F4F8F7] hover:text-[#0F2E2B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077] cursor-pointer disabled:opacity-50';

const formatDate = (iso: string) =>
  new Date(iso).toLocaleString('es-PE', { dateStyle: 'medium', timeStyle: 'short' });

/** Excel de resultados, generado al momento con los datos guardados */
async function downloadResults(batch: BatchSummary, rows: BatchRow[]) {
  const XLSX = await import('xlsx');
  const sheet = XLSX.utils.json_to_sheet(buildResultsSheet(batch.kind, rows, driveFileUrl));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Resultados');
  const bytes = XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  const name = batch.title.replace(/[\\/:*?"<>|]+/g, '-');
  triggerDownload(
    new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    `${name} - resultados.xlsx`
  );
}

function senderLabel(sender: string | null): string | null {
  if (!sender) return null;
  return sender === APP_SENDER ? 'Gmail de Uniautomate' : sender;
}

/** Historial de lotes de la cuenta: qué se generó, a quién le llegó el correo y dónde quedaron los PDFs. */
export const HistoryPage: React.FC<HistoryPageProps> = ({ onStart }) => {
  const { status, history } = useAuth();
  const [batches, setBatches] = useState<BatchSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<BatchSummary | null>(null);
  const [toDelete, setToDelete] = useState<BatchSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    if (!history) return;
    setLoading(true);
    setError(null);
    try {
      setBatches(await history.listBatches());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar tu historial.');
    } finally {
      setLoading(false);
    }
  }, [history]);

  useEffect(() => {
    load();
  }, [load]);

  const confirmDelete = async () => {
    if (!history || !toDelete) return;
    setDeleting(true);
    try {
      await history.deleteBatch(toDelete);
      setBatches((prev) => prev?.filter((b) => b.id !== toDelete.id) ?? null);
      if (selected?.id === toDelete.id) setSelected(null);
      setToDelete(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo eliminar el lote.');
      setToDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  if (status === 'disabled') {
    return (
      <PageFrame>
        <p className="text-sm text-[#4B635F]">Este sitio no tiene cuentas activadas, así que no guarda historial.</p>
      </PageFrame>
    );
  }

  if (status === 'loading') {
    return (
      <PageFrame>
        <p className="text-sm text-[#4B635F]" aria-live="polite">Cargando…</p>
      </PageFrame>
    );
  }

  if (status === 'signedOut') {
    return (
      <PageFrame>
        <div className="max-w-md space-y-4 border-t-2 border-[#0F2E2B] pt-6">
          <p className="text-base text-[#0F2E2B]">
            Inicia sesión para ver los lotes que generaste y enviaste. Generar certificados sin cuenta sigue funcionando
            igual.
          </p>
          <GoogleSignInButton width={280} />
        </div>
      </PageFrame>
    );
  }

  if (selected) {
    return <BatchDetail batch={selected} onBack={() => setSelected(null)} onDelete={() => setToDelete(selected)}>
      <DeleteDialog batch={toDelete} deleting={deleting} onCancel={() => setToDelete(null)} onConfirm={confirmDelete} />
    </BatchDetail>;
  }

  return (
    <PageFrame
      action={
        <Button
          variant="outline"
          size="sm"
          leftIcon={<RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />}
          onClick={load}
          disabled={loading}
        >
          Actualizar
        </Button>
      }
    >
      {error && (
        <p role="alert" className="mb-4 text-sm text-rose-700">
          {error}
        </p>
      )}

      {batches === null && !error && <p className="text-sm text-[#4B635F]" aria-live="polite">Cargando tu historial…</p>}

      {batches?.length === 0 && (
        <div className="max-w-lg space-y-4 border-t-2 border-[#0F2E2B] pt-6">
          <p className="text-base text-[#0F2E2B]">
            Aún no hay lotes. Cada vez que generes certificados o envíes correos con tu sesión iniciada, quedarán aquí.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => onStart('certificates')}>Crear certificados</Button>
            <Button variant="outline" onClick={() => onStart('mailer')}>
              Enviar correos
            </Button>
          </div>
        </div>
      )}

      {batches && batches.length > 0 && (
        <div className="overflow-hidden rounded-[6px] border border-[#0F2E2B]/12 bg-white">
          <table className="w-full text-sm">
            <caption className="sr-only">Lotes guardados en tu historial, del más reciente al más antiguo</caption>
            <thead className="hidden bg-[#E7F1EF] md:table-header-group">
              <tr>
                <th scope="col" className={headCell}>Lote</th>
                <th scope="col" className={headCell}>Certificados</th>
                <th scope="col" className={headCell}>Correos</th>
                <th scope="col" className={`${headCell} text-right`}>
                  <span className="sr-only">Acciones</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#0F2E2B]/[0.08]">
              {batches.map((b) => (
                <BatchRowView
                  key={b.id}
                  batch={b}
                  onOpen={() => setSelected(b)}
                  onDelete={() => setToDelete(b)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      <DeleteDialog batch={toDelete} deleting={deleting} onCancel={() => setToDelete(null)} onConfirm={confirmDelete} />
    </PageFrame>
  );
};

const PageFrame: React.FC<{ children: React.ReactNode; action?: React.ReactNode }> = ({ children, action }) => (
  <div className="mx-auto w-full max-w-6xl px-4 pt-8 pb-16 sm:px-6 animate-fadeIn">
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="text-2xl font-bold tracking-tight text-[#0F2E2B]">Historial</h2>
        <p className="mt-1 text-sm text-[#4B635F]">Tus lotes de certificados y envíos de correo. Los PDF no se guardan aquí.</p>
      </div>
      {action}
    </div>
    {children}
  </div>
);

const BatchRowView: React.FC<{ batch: BatchSummary; onOpen: () => void; onDelete: () => void }> = ({
  batch: b,
  onOpen,
  onDelete,
}) => {
  const isCertificates = b.kind === 'certificates';
  return (
    <tr className="block px-4 py-4 md:table-row md:p-0">
      <th scope="row" className="block text-left font-normal md:table-cell md:px-4 md:py-4">
        <button
          type="button"
          onClick={onOpen}
          className="text-left font-semibold text-[#0F2E2B] underline-offset-4 hover:text-[#208077] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077] rounded-[4px] cursor-pointer"
        >
          {b.title}
        </button>
        <span className="mt-0.5 block text-sm text-[#4B635F]">
          {formatDate(b.created_at)} · {b.total_rows} {b.total_rows === 1 ? 'persona' : 'personas'}
        </span>
      </th>
      <td className="mt-2 block tabular-nums text-[#0F2E2B] md:mt-0 md:table-cell md:px-4 md:py-4">
        <span className="md:hidden text-xs font-semibold uppercase tracking-[0.08em] [font-stretch:80%] text-[#208077]">Certificados: </span>
        {isCertificates ? (
          <>
            {b.generated_count} de {b.total_rows}
            {b.not_generated_count > 0 && (
              <span className="ml-2 text-sm text-rose-700">{b.not_generated_count} sin generar</span>
            )}
          </>
        ) : (
          <span className="text-[#4B635F]">Solo correos</span>
        )}
      </td>
      <td className="mt-1 block tabular-nums text-[#0F2E2B] md:mt-0 md:table-cell md:px-4 md:py-4">
        <span className="md:hidden text-xs font-semibold uppercase tracking-[0.08em] [font-stretch:80%] text-[#208077]">Correos: </span>
        {b.emails_sent + b.emails_failed === 0 && !b.email_sender ? (
          <span className="text-[#4B635F]">No enviados</span>
        ) : (
          <>
            {b.emails_sent} {b.emails_sent === 1 ? 'enviado' : 'enviados'}
            {b.emails_failed > 0 && (
              <span className="ml-2 text-sm text-rose-700">
                {b.emails_failed} {b.emails_failed === 1 ? 'fallido' : 'fallidos'}
              </span>
            )}
          </>
        )}
      </td>
      <td className="mt-2 flex items-center gap-1 md:mt-0 md:table-cell md:px-4 md:py-4 md:text-right">
        <div className="inline-flex items-center gap-1">
          {b.drive_folder_id && (
            <a
              href={driveFolderUrl(b.drive_folder_id)}
              target="_blank"
              rel="noreferrer"
              className={iconButton}
              aria-label={`Abrir la carpeta de Drive de ${b.title}`}
              title="Carpeta en Google Drive"
            >
              <ExternalLink className="h-4 w-4" />
            </a>
          )}
          <button type="button" onClick={onOpen} className={iconButton} aria-label={`Ver el detalle de ${b.title}`} title="Ver detalle">
            <FileSpreadsheet className="h-4 w-4" />
          </button>
          <button type="button" onClick={onDelete} className={iconButton} aria-label={`Eliminar ${b.title} del historial`} title="Eliminar">
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </td>
    </tr>
  );
};

type RowFilter = 'all' | 'notGenerated' | 'emailSent' | 'emailFailed';

const CERT_BADGE: Record<BatchRow['certificate_status'], 'success' | 'error' | 'warning' | 'neutral'> = {
  generated: 'success',
  failed: 'error',
  skipped: 'warning',
  not_applicable: 'neutral',
};

const EMAIL_BADGE: Record<BatchRow['email_status'], 'success' | 'error' | 'warning' | 'neutral'> = {
  sent: 'success',
  failed: 'error',
  unconfirmed: 'warning',
  not_sent: 'neutral',
};

const BatchDetail: React.FC<{
  batch: BatchSummary;
  onBack: () => void;
  onDelete: () => void;
  children?: React.ReactNode;
}> = ({ batch, onBack, onDelete, children }) => {
  const { history } = useAuth();
  const [rows, setRows] = useState<BatchRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<RowFilter>('all');
  const [busy, setBusy] = useState<'list' | 'results' | null>(null);
  const isCertificates = batch.kind === 'certificates';

  useEffect(() => {
    if (!history) return;
    let active = true;
    history
      .getBatchRows(batch.id)
      .then((r) => active && setRows(r))
      .catch((err) => active && setError(err instanceof Error ? err.message : 'No se pudo cargar el detalle.'));
    return () => {
      active = false;
    };
  }, [history, batch.id]);

  const counts = useMemo(() => {
    const list = rows ?? [];
    return {
      all: list.length,
      notGenerated: list.filter((r) => r.certificate_status === 'failed' || r.certificate_status === 'skipped').length,
      emailSent: list.filter((r) => r.email_status === 'sent').length,
      emailFailed: list.filter((r) => r.email_status === 'failed' || r.email_status === 'unconfirmed').length,
    };
  }, [rows]);

  const visible = (rows ?? []).filter((r) => {
    if (filter === 'notGenerated') return r.certificate_status === 'failed' || r.certificate_status === 'skipped';
    if (filter === 'emailSent') return r.email_status === 'sent';
    if (filter === 'emailFailed') return r.email_status === 'failed' || r.email_status === 'unconfirmed';
    return true;
  });

  const filters: [RowFilter, string][] = [
    ['all', `Todos (${counts.all})`],
    ...(isCertificates ? ([['notGenerated', `Sin certificado (${counts.notGenerated})`]] as [RowFilter, string][]) : []),
    ['emailSent', `Correo enviado (${counts.emailSent})`],
    ['emailFailed', `Correo fallido (${counts.emailFailed})`],
  ];

  const handleDownloadList = async () => {
    if (!history || !batch.list_file_path) return;
    setBusy('list');
    setError(null);
    try {
      triggerDownload(await history.downloadList(batch.list_file_path), batch.list_file_name || 'lista');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo descargar la lista.');
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadResults = async () => {
    if (!rows) return;
    setBusy('results');
    try {
      await downloadResults(batch, rows);
    } finally {
      setBusy(null);
    }
  };

  const facts: [string, React.ReactNode][] = [
    ['Fecha', formatDate(batch.created_at)],
  ];
  if (batch.template_name) facts.push(['Plantilla', batch.template_name]);
  if (batch.list_file_name) facts.push(['Lista', batch.list_file_name]);
  if (batch.drive_folder_id) {
    facts.push([
      'Drive',
      <a
        href={driveFolderUrl(batch.drive_folder_id)}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1 text-[#208077] underline-offset-4 hover:underline"
      >
        {batch.drive_folder_name || 'Abrir carpeta'}
        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
      </a>,
    ]);
  }
  const sender = senderLabel(batch.email_sender);
  if (sender) facts.push(['Remitente', sender]);
  if (batch.email_subject) facts.push(['Asunto', batch.email_subject]);

  return (
    <div className="mx-auto w-full max-w-6xl px-4 pt-8 pb-16 sm:px-6 animate-fadeIn">
      <button
        type="button"
        onClick={onBack}
        className="mb-4 inline-flex items-center gap-1.5 rounded-[4px] text-sm font-semibold text-[#208077] underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077] cursor-pointer"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Historial
      </button>

      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <h2 className="max-w-3xl text-2xl font-bold tracking-tight text-[#0F2E2B] [text-wrap:balance]">{batch.title}</h2>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            leftIcon={<Download className="h-4 w-4" />}
            onClick={handleDownloadResults}
            isLoading={busy === 'results'}
            disabled={!rows}
          >
            Excel de resultados
          </Button>
          {batch.list_file_path && (
            <Button
              variant="outline"
              size="sm"
              leftIcon={<FileSpreadsheet className="h-4 w-4" />}
              onClick={handleDownloadList}
              isLoading={busy === 'list'}
            >
              Lista original
            </Button>
          )}
          <Button variant="ghost" size="sm" leftIcon={<Trash2 className="h-4 w-4" />} onClick={onDelete}>
            Eliminar
          </Button>
        </div>
      </div>

      <dl className="mb-8 max-w-2xl border-t-2 border-[#0F2E2B]">
        {facts.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[7rem_1fr] gap-3 border-b border-[#0F2E2B]/12 py-2 text-sm">
            <dt className="text-xs font-semibold uppercase leading-5 tracking-[0.08em] [font-stretch:80%] text-[#208077]">{label}</dt>
            <dd className="min-w-0 break-words text-[#0F2E2B]">{value}</dd>
          </div>
        ))}
      </dl>

      {error && (
        <p role="alert" className="mb-4 text-sm text-rose-700">
          {error}
        </p>
      )}

      <div className="mb-3 inline-flex flex-wrap rounded-[6px] border border-[#0F2E2B]/12 bg-[#F4F8F7] p-0.5 text-sm" role="group" aria-label="Filtrar personas">
        {filters.map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            onClick={() => setFilter(key)}
            className={`rounded-[4px] px-3 py-1.5 tabular-nums transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#208077] ${
              filter === key ? 'bg-white font-semibold text-[#0F2E2B]' : 'text-[#4B635F] hover:text-[#0F2E2B]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {rows === null && !error && <p className="text-sm text-[#4B635F]" aria-live="polite">Cargando personas…</p>}

      {rows && (
        <div className="max-h-[32rem] overflow-auto rounded-[6px] border border-[#0F2E2B]/12 bg-white">
          <table className="w-full text-sm">
            <caption className="sr-only">Resultado por persona</caption>
            <thead className="sticky top-0 bg-[#E7F1EF]">
              <tr>
                <th scope="col" className={`${headCell} w-14`}>Fila</th>
                <th scope="col" className={headCell}>Nombre</th>
                <th scope="col" className={`${headCell} hidden sm:table-cell`}>Correo</th>
                {isCertificates && <th scope="col" className={headCell}>Certificado</th>}
                <th scope="col" className={headCell}>Envío</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#0F2E2B]/[0.08]">
              {visible.map((r) => (
                <tr key={r.recipient_key} className="align-top">
                  <td className="px-4 py-2 tabular-nums text-[#4B635F]">{r.row_number}</td>
                  <td className="px-4 py-2 text-[#0F2E2B]">
                    <span className="block max-w-[16rem] truncate">{r.name || '—'}</span>
                    <span className="block max-w-[16rem] truncate text-[#4B635F] sm:hidden">{r.email}</span>
                  </td>
                  <td className="hidden max-w-[16rem] truncate px-4 py-2 text-[#4B635F] sm:table-cell">{r.email || '—'}</td>
                  {isCertificates && (
                    <td className="px-4 py-2">
                      <Badge size="sm" variant={CERT_BADGE[r.certificate_status]}>
                        {CERTIFICATE_STATUS_LABEL[r.certificate_status]}
                      </Badge>
                      {r.certificate_note && <span className="mt-1 block max-w-[16rem] text-xs text-[#4B635F]">{r.certificate_note}</span>}
                      {r.drive_file_id && (
                        <a
                          href={driveFileUrl(r.drive_file_id)}
                          target="_blank"
                          rel="noreferrer"
                          className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-[#208077] underline-offset-4 hover:underline"
                        >
                          Ver PDF <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      )}
                    </td>
                  )}
                  <td className="px-4 py-2">
                    <Badge size="sm" variant={EMAIL_BADGE[r.email_status]}>
                      {EMAIL_STATUS_LABEL[r.email_status]}
                    </Badge>
                    {r.email_note && <span className="mt-1 block max-w-[16rem] text-xs text-rose-700">{r.email_note}</span>}
                  </td>
                </tr>
              ))}
              {visible.length === 0 && (
                <tr>
                  <td colSpan={isCertificates ? 5 : 4} className="px-4 py-8 text-center text-[#4B635F]">
                    Nadie en esta categoría.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {children}
    </div>
  );
};

const DeleteDialog: React.FC<{
  batch: BatchSummary | null;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}> = ({ batch, deleting, onCancel, onConfirm }) => (
  <ConfirmDialog
    isOpen={batch !== null}
    title="¿Eliminar este lote del historial?"
    confirmLabel="Eliminar"
    tone="danger"
    isConfirming={deleting}
    onCancel={onCancel}
    onConfirm={onConfirm}
  >
    <p>Se borran el detalle por persona y la lista guardada. No se puede deshacer.</p>
    {batch?.drive_folder_id && <p className="mt-2 text-slate-600">Los PDF en Google Drive se quedan allí.</p>}
  </ConfirmDialog>
);
