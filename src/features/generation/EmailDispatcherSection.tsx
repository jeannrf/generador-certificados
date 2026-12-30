import React, { useState, useEffect, useRef } from 'react';
import {
  Recipient,
  EmailConfig,
  EmailCampaign,
  EmailDeliveryRecord,
  EmailInlineImage,
} from '../../domain/types';
import { Card } from '../../ui/Card';
import { Button } from '../../ui/Button';
import { ProgressBar } from '../../ui/ProgressBar';
import { Badge } from '../../ui/Badge';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import {
  sendEmail,
  uint8ArrayToBase64,
  loadEmailConfigFromStorage,
  saveEmailConfigToStorage,
  EmailConfigVariant,
  fetchAppQuota,
} from '../../infra/email/emailClient';
import { saveCampaign, loadCampaign, clearCampaign } from '../../infra/email/campaignStorage';
import { loadSendLog, recordSentEmail } from '../../infra/email/sendLog';
import {
  interpolateEmailVariables,
  validateEmailConfig,
  buildDeliveryReportCsv,
  ensureHtmlEmailBody,
  getCampaignRecords,
  summarizeCampaign,
  getUnsentRecipients,
  summarizeDailyQuota,
  gmailDailyLimit,
  withInlineImage,
  INLINE_IMAGE_CID,
} from '../../domain/email';
import { inlineImageDataUrl, loadInlineImage, saveInlineImage } from '../../infra/email/inlineImage';
import { InlineImageField } from './InlineImageField';
import { triggerDownload } from '../../infra/zipExporter';
import { buildMimeMessage } from '../../infra/email/gmailClient';
import { APP_SENDER, buildEmailUpdates } from '../../domain/history';
import { useAuth } from '../auth/AuthProvider';
import { ConnectInTabLink } from './ConnectInTabLink';
import { useGmailSender } from './useGmailSender';
import {
  Send,
  CheckCircle2,
  AlertCircle,
  Download,
  Settings,
  Pause,
  Play,
  RotateCcw,
  Eye,
  Paperclip,
  History,
} from 'lucide-react';

export interface EmailAttachmentFile {
  fileName: string;
  pdfBytes: Uint8Array;
}

interface EmailDispatcherSectionProps {
  recipients: Recipient[];
  /** 'certificates' adjunta un PDF por persona; 'mail' envía solo el mensaje */
  variant?: EmailConfigVariant;
  /** Genera el PDF adjunto de cada destinatario (solo en modo certificados) */
  buildAttachment?: (recipient: Recipient) => Promise<EmailAttachmentFile>;
  /** Variables adicionales que se ofrecen para insertar (p. ej. 'enlace' al PDF en Drive) */
  extraVariables?: string[];
  /** Registro en el historial de la cuenta: devuelve el lote donde guardar el estado de cada correo */
  history?: { ensureBatch: (targets: Recipient[]) => Promise<string | null> };
}

type SenderMode = 'app' | 'gmail';
const SENDER_MODE_KEY = 'email_sender_mode_v1';

/** null hasta que la persona elige: la primera vez se le pregunta desde qué cuenta enviar */
function loadSenderMode(): SenderMode | null {
  try {
    const saved = localStorage.getItem(SENDER_MODE_KEY);
    return saved === 'gmail' || saved === 'app' ? saved : null;
  } catch {
    return null;
  }
}

function saveSenderMode(mode: SenderMode) {
  try {
    localStorage.setItem(SENDER_MODE_KEY, mode);
  } catch {
    // sin almacenamiento: se elige de nuevo la próxima vez
  }
}

/** Guardar el estado de los correos en el historial cada pocos segundos, no tras cada envío */
const HISTORY_FLUSH_MS = 4000;

// Pausa entre correos para respetar el ritmo de Gmail
const SEND_DELAY_MS = 1500;
// Espera antes de reintentar automáticamente un correo que falló
const RETRY_DELAY_MS = 4000;
// Tras esta cantidad de fallos seguidos se pausa el envío (suele ser un bloqueo temporal de Gmail)
const MAX_CONSECUTIVE_FAILURES = 5;

const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));

type ResultsFilter = 'all' | 'sent' | 'failed' | 'pending';

const STATUS_LABEL: Record<EmailDeliveryRecord['status'], string> = {
  sent: 'Enviado',
  error: 'Falló',
  sending: 'Sin confirmar',
  pending: 'Pendiente',
  skipped: 'Omitido',
};

const STATUS_BADGE: Record<EmailDeliveryRecord['status'], 'success' | 'error' | 'warning' | 'neutral'> = {
  sent: 'success',
  error: 'error',
  sending: 'warning',
  pending: 'neutral',
  skipped: 'neutral',
};

const COPY = {
  certificates: {
    title: 'Enviar por correo',
    subtitle: 'Cada persona recibe su certificado adjunto en un correo propio.',
    senderPlaceholder: 'Ej: Equipo de capacitación',
    subjectPlaceholder: 'Tu certificado — {nombre}',
    bodyPlaceholder: 'Hola {nombre},\n\nAdjuntamos tu certificado del curso.\n\nSaludos,\nEl equipo de capacitación',
    testDescription: 'Te llega igual que a la primera persona de la lista, con su certificado adjunto.',
    testSuccess: (to: string) => `Prueba enviada a ${to}. Si no la ves, revisa la carpeta de spam.`,
    massTitle: 'Después, envía a tu lista',
    massButton: (n: number) => `Revisar y enviar a ${n} ${n === 1 ? 'persona' : 'personas'}`,
    attachmentLabel: 'Su certificado en PDF',
    sending: 'Enviando certificados...',
    reportPrefix: 'Reporte_Envios_Certificados',
  },
  mail: {
    title: 'Tu mensaje',
    subtitle: 'Cada persona recibe un correo propio con los datos de su fila.',
    senderPlaceholder: 'Ej: Equipo de Eventos UNI',
    subjectPlaceholder: 'Hola {nombre}, tenemos novedades para ti',
    bodyPlaceholder: 'Hola {nombre},\n\nTe escribimos para contarte...\n\nSaludos,\nEl equipo',
    testDescription: 'Te llega igual que a la primera persona de la lista.',
    testSuccess: (to: string) => `Prueba enviada a ${to}. Si no la ves, revisa la carpeta de spam.`,
    massTitle: 'Después, envía a tu lista',
    massButton: (n: number) => `Revisar y enviar a ${n} ${n === 1 ? 'persona' : 'personas'}`,
    attachmentLabel: '',
    sending: 'Enviando correos...',
    reportPrefix: 'Reporte_Envios_Correos',
  },
};

export const EmailDispatcherSection: React.FC<EmailDispatcherSectionProps> = ({
  recipients,
  variant = 'certificates',
  buildAttachment,
  extraVariables = [],
  history,
}) => {
  const copy = COPY[variant];
  const auth = useAuth();
  // Todos envían con la cuenta de Uniautomate, con o sin sesión (ADR-012, 2026-12-22). El envío con el
  // Gmail propio queda en el código pero oculto: sin verificar la app, Google muestra un aviso que asusta.
  const SENDER_OPTIONS: SenderMode[] = ['app'];
  const [storedSenderMode, setSenderModeState] = useState<SenderMode | null>(() => loadSenderMode() ?? 'app');
  const senderMode: SenderMode | null =
    storedSenderMode && SENDER_OPTIONS.includes(storedSenderMode) ? storedSenderMode : SENDER_OPTIONS[0];
  const setSenderMode = (mode: SenderMode) => {
    setSenderModeState(mode);
    saveSenderMode(mode);
  };
  const gmail = useGmailSender(senderMode === 'gmail', auth.user?.email || undefined);
  // Cupo de hoy con el Gmail de Uniautomate (lo informa el servidor; es por persona)
  const [appQuota, setAppQuotaState] = useState<{ limit: number; remaining: number } | null>(null);
  const appQuotaRef = useRef(appQuota);
  const setAppQuota = (quota: { limit: number; remaining: number }) => {
    appQuotaRef.current = quota;
    setAppQuotaState(quota);
  };
  // Con la cuenta propia, el conteo local es por cuenta de Gmail
  const gmailAccount = senderMode === 'gmail' ? gmail.account : null;
  useEffect(() => {
    // Con sesión, el cupo de la persona; sin sesión, el de su conexión
    if (auth.status === 'loading') return;
    let active = true;
    auth.getAccessToken().then(async (token) => {
      const quota = await fetchAppQuota(token ?? undefined);
      if (active && quota) setAppQuota(quota);
    });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.status, auth.user?.id]);
  const historyRepoRef = useRef(auth.history);
  historyRepoRef.current = auth.history;
  const dirtyRecordsRef = useRef<Set<string>>(new Set());
  const flushTimerRef = useRef<number | null>(null);
  // Configuración cargada desde localStorage (abierta por defecto)
  const [config, setConfig] = useState<EmailConfig>(() => loadEmailConfigFromStorage(variant));
  const [isConfigOpen, setIsConfigOpen] = useState(true);
  // Imagen dentro del mensaje: solo en el envío de correos simples
  const allowsImage = variant === 'mail';
  const [inlineImage, setInlineImageState] = useState<EmailInlineImage | null>(() =>
    allowsImage ? loadInlineImage() : null
  );
  const [imageNotSaved, setImageNotSaved] = useState(false);
  const setInlineImage = (image: EmailInlineImage | null) => {
    setInlineImageState(image);
    setImageNotSaved(!saveInlineImage(image));
  };
  const [emailViewMode, setEmailViewMode] = useState<'write' | 'preview'>('write');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const insertVariable = (varName: string) => {
    if (!textareaRef.current) {
      setConfig((prev) => ({ ...prev, htmlBody: prev.htmlBody + ` {${varName}}` }));
      return;
    }
    const el = textareaRef.current;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const text = config.htmlBody;
    const before = text.substring(0, start);
    const after = text.substring(end);
    const updated = `${before}{${varName}}${after}`;
    setConfig((prev) => ({ ...prev, htmlBody: updated }));
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(start + varName.length + 2, start + varName.length + 2);
    }, 10);
  };

  // Sección chiquita requerida: "pon tu correo y prueba"
  const [testEmail, setTestEmail] = useState(() => auth.user?.email ?? '');
  // La prueba va por defecto al correo de la sesión: un clic en vez de escribirlo
  useEffect(() => {
    const own = auth.user?.email || gmail.account;
    if (own) setTestEmail((current) => current || own);
  }, [auth.user?.email, gmail.account]);
  const [isSendingTest, setIsSendingTest] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  // Correo al que llegó la última prueba con el mensaje actual (se invalida si el mensaje cambia)
  const [testSentTo, setTestSentTo] = useState<string | null>(null);
  useEffect(() => {
    setTestSentTo(null);
  }, [config.subject, config.htmlBody, config.senderName, inlineImage]);

  // Acción irreversible esperando confirmación del usuario
  const [pendingAction, setPendingAction] = useState<
    { kind: 'start' | 'retry'; targets: Recipient[] } | { kind: 'new'; unsent: number } | null
  >(null);

  // Envío masivo
  const recipientsWithEmail = recipients.filter(
    (r) =>
      r.email &&
      r.email.trim() !== '' &&
      !r.issues.some((i) => i.severity === 'error' || i.code === 'INVALID_EMAIL')
  );

  // Envío en curso o recuperado de una sesión anterior (persistido tras cada correo)
  // Un envío ya terminado con una lista distinta a la actual no se restaura: se empieza uno nuevo
  const [campaign, setCampaign] = useState<EmailCampaign | null>(() => {
    const saved = loadCampaign(variant);
    if (!saved || getUnsentRecipients(saved).length > 0) return saved;
    const savedEmails = new Set(saved.recipients.map((r) => (r.email ?? '').trim().toLowerCase()));
    const sameList =
      savedEmails.size === recipientsWithEmail.length &&
      recipientsWithEmail.every((r) => savedEmails.has((r.email ?? '').trim().toLowerCase()));
    if (sameList || recipientsWithEmail.length === 0) return saved;
    clearCampaign(variant);
    return null;
  });
  const campaignRef = useRef<EmailCampaign | null>(campaign);
  const [wasRestored] = useState(() => campaign !== null && getUnsentRecipients(campaign).length > 0);
  const [runStatus, setRunStatus] = useState<'idle' | 'sending' | 'paused'>('idle');
  const [runProgress, setRunProgress] = useState({ current: 0, total: 0 });
  const [currentRecipientName, setCurrentRecipientName] = useState<string>();
  // Correos enviados con éxito en las últimas 24 h (cupo diario de Gmail)
  const [sendLog, setSendLog] = useState<number[]>([]);
  useEffect(() => {
    setSendLog(gmailAccount ? loadSendLog(gmailAccount) : []);
  }, [gmailAccount]);
  const [autoPauseReason, setAutoPauseReason] = useState<string | null>(null);
  const [resultsFilter, setResultsFilter] = useState<ResultsFilter>('all');

  const isCancelledRef = useRef(false);
  const isPausedRef = useRef(false);

  // Refrescar el cupo cada minuto para que se liberen los envíos que cumplen 24 h
  useEffect(() => {
    if (!gmailAccount) return;
    const timer = setInterval(() => setSendLog(loadSendLog(gmailAccount)), 60_000);
    return () => clearInterval(timer);
  }, [gmailAccount]);

  // Avisar antes de cerrar o recargar mientras se están enviando correos
  useEffect(() => {
    if (runStatus === 'idle') return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [runStatus]);

  // Guardar configuración cuando cambie
  useEffect(() => {
    saveEmailConfigToStorage(config, variant);
  }, [config, variant]);

  /**
   * Envía un correo ya personalizado por el remitente elegido: el Gmail de Uniautomate (función del servidor,
   * exige sesión) o el Gmail de la propia persona (API de Gmail desde el navegador).
   */
  const deliver = async (
    to: string,
    rec: Recipient,
    attachmentFile?: EmailAttachmentFile
  ): Promise<{ ok: boolean; error?: string; remainingQuota?: number }> => {
    const subject = interpolateEmailVariables(config.subject, rec);
    // Los datos de la lista se escapan igual que en la vista previa: lo que se ve es lo que llega
    const body = ensureHtmlEmailBody(interpolateEmailVariables(config.htmlBody, rec, { escapeForHtml: true }));
    const image = allowsImage ? inlineImage : null;
    const html = image ? withInlineImage(body, image, `cid:${INLINE_IMAGE_CID}`) : body;

    if (senderMode === 'gmail') {
      const sender = gmail.sender.current;
      if (!sender || !gmail.account) return { ok: false, error: 'Conecta tu cuenta de Gmail para enviar.' };
      return sender.send(
        buildMimeMessage({
          from: { name: config.senderName, email: gmail.account },
          to,
          subject,
          html,
          attachment: attachmentFile && { filename: attachmentFile.fileName, bytes: attachmentFile.pdfBytes },
          inlineImage: image
            ? { filename: image.filename, mimeType: image.mimeType, base64: image.base64, cid: INLINE_IMAGE_CID }
            : undefined,
        })
      );
    }

    const result = await sendEmail({
      to,
      subject,
      htmlBody: html,
      senderName: config.senderName,
      attachment: attachmentFile && {
        filename: attachmentFile.fileName,
        base64: uint8ArrayToBase64(attachmentFile.pdfBytes),
      },
      inlineImage: image ? { filename: image.filename, base64: image.base64 } : undefined,
      accessToken: (await auth.getAccessToken()) ?? undefined,
    });
    if (typeof result.remainingQuota === 'number') {
      setAppQuota({ limit: result.limit ?? appQuotaRef.current?.limit ?? 0, remaining: result.remainingQuota });
    }
    return result;
  };

  /** Con "Mi cuenta de Gmail", renueva el permiso dentro del clic (la ventana de Google solo se abre en un clic) */
  const ensureSenderReady = async (): Promise<string | null> => {
    if (!senderMode) return 'Elige desde qué cuenta enviar.';
    if (senderMode !== 'gmail') return null;
    if (!gmail.account) return 'Conecta tu cuenta de Gmail para enviar.';
    try {
      await gmail.ensureToken();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : 'No se pudo renovar el acceso a tu Gmail.';
    }
  };

  // Enviar correo de prueba unitario ("pon tu correo y prueba")
  const handleSendTestEmail = async () => {
    const senderProblem = await ensureSenderReady();
    if (senderProblem) {
      setTestFeedback({ type: 'error', text: senderProblem });
      return;
    }
    if (!testEmail.trim() || !testEmail.includes('@')) {
      setTestFeedback({
        type: 'error',
        text: 'Por favor ingresa un correo electrónico válido.',
      });
      return;
    }

    const validation = validateEmailConfig(config);
    if (!validation.isValid) {
      setIsConfigOpen(true);
      setTestFeedback({
        type: 'error',
        text: validation.errors[0] || 'Por favor verifica la configuración de envío.',
      });
      return;
    }

    setIsSendingTest(true);
    setTestFeedback(null);

    try {
      // 1. Tomar destinatario de ejemplo y generar el PDF si corresponde
      const sampleRec: Recipient = recipientsWithEmail[0] || {
        id: 'sample_test',
        rowNumber: 1,
        name: 'Participante de Prueba',
        email: testEmail.trim(),
        extra: { Curso: 'Taller de Certificación' },
        issues: [],
      };

      const testRecWithTargetEmail: Recipient = {
        ...sampleRec,
        email: testEmail.trim(),
      };

      const attachmentFile = buildAttachment ? await buildAttachment(testRecWithTargetEmail) : undefined;

      // 2. Enviar con el remitente elegido
      const result = await deliver(testEmail.trim(), testRecWithTargetEmail, attachmentFile);

      if (result.ok) {
        if (gmailAccount) setSendLog(recordSentEmail(gmailAccount));
        setTestSentTo(testEmail.trim());
        setTestFeedback({
          type: 'success',
          text: copy.testSuccess(testEmail.trim()),
        });
      } else {
        setTestFeedback({
          type: 'error',
          text: result.error || 'Error al enviar el correo de prueba.',
        });
      }
    } catch (err: any) {
      setTestFeedback({
        type: 'error',
        text: err?.message || 'Error inesperado al enviar el correo de prueba.',
      });
    } finally {
      setIsSendingTest(false);
    }
  };

  const commitCampaign = (next: EmailCampaign | null) => {
    campaignRef.current = next;
    setCampaign(next);
    if (next) saveCampaign(variant, next);
    else clearCampaign(variant);
  };

  /** Guarda en el historial los correos que cambiaron desde la última vez */
  const flushHistory = async () => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const camp = campaignRef.current;
    const repo = historyRepoRef.current;
    if (!camp?.historyBatchId || !repo || dirtyRecordsRef.current.size === 0) return;
    const ids = [...dirtyRecordsRef.current];
    dirtyRecordsRef.current.clear();
    const records = ids.map((id) => camp.records[id]).filter(Boolean);
    try {
      await repo.saveEmailStatuses(camp.historyBatchId, buildEmailUpdates(camp.recipients, records));
    } catch (err) {
      // Se reintenta con el próximo guardado; el envío no se detiene por el historial
      ids.forEach((id) => dirtyRecordsRef.current.add(id));
      console.warn('No se pudo guardar el estado de los correos en el historial:', err);
    }
  };

  const scheduleHistoryFlush = (recipientId: string) => {
    dirtyRecordsRef.current.add(recipientId);
    if (flushTimerRef.current === null) {
      flushTimerRef.current = window.setTimeout(() => void flushHistory(), HISTORY_FLUSH_MS);
    }
  };

  // Al salir de la pantalla, guardar lo pendiente
  useEffect(
    () => () => {
      void flushHistory();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const setRecord = (record: EmailDeliveryRecord) => {
    const current = campaignRef.current;
    if (!current) return;
    commitCampaign({
      ...current,
      updatedAt: new Date().toISOString(),
      records: { ...current.records, [record.recipientId]: record },
    });
    scheduleHistoryFlush(record.recipientId);
  };

  /** Asocia el envío a un lote del historial (sin frenar el envío si falla) */
  const linkHistory = async (targets: Recipient[]) => {
    const repo = historyRepoRef.current;
    if (!history || !repo) return;
    try {
      const batchId = await history.ensureBatch(targets);
      const current = campaignRef.current;
      if (!batchId || !current) return;
      commitCampaign({ ...current, historyBatchId: batchId });
      await repo.saveEmailSender(batchId, senderMode === 'gmail' ? gmail.account ?? '' : APP_SENDER, config.subject);
      // Lo enviado mientras se creaba el lote también se guarda
      Object.keys(campaignRef.current?.records ?? {}).forEach((id) => dirtyRecordsRef.current.add(id));
      await flushHistory();
    } catch (err) {
      console.warn('No se pudo registrar el envío en el historial:', err);
    }
  };

  const ensureValidConfig = (): boolean => {
    const validation = validateEmailConfig(config);
    if (!validation.isValid) {
      setTestFeedback({
        type: 'error',
        text: validation.errors[0] || 'Por favor verifica la configuración de envío.',
      });
      setIsConfigOpen(true);
    }
    return validation.isValid;
  };

  const sendOne = async (rec: Recipient): Promise<{ ok: boolean; error?: string; remainingQuota?: number }> => {
    try {
      const attachmentFile = buildAttachment ? await buildAttachment(rec) : undefined;
      return await deliver(rec.email!.trim(), rec, attachmentFile);
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Error desconocido' };
    }
  };

  // Envía a la lista indicada guardando el estado de cada persona tras cada correo
  const runSend = async (targets: Recipient[]) => {
    isCancelledRef.current = false;
    isPausedRef.current = false;
    setAutoPauseReason(null);
    setRunStatus('sending');
    setRunProgress({ current: 0, total: targets.length });

    let consecutiveFailures = 0;

    for (let i = 0; i < targets.length; i++) {
      while (isPausedRef.current && !isCancelledRef.current) {
        await wait(500);
      }
      if (isCancelledRef.current) break;

      // Sin cupo de hoy en la cuenta de Uniautomate: pausar (el servidor rechazaría el resto)
      if (senderMode === 'app' && appQuotaRef.current && appQuotaRef.current.remaining <= 0) {
        isPausedRef.current = true;
        setRunStatus('paused');
        setAutoPauseReason(
          `Llegaste a tu límite de ${appQuotaRef.current.limit} correos por día con la cuenta de Uniautomate. Detén el envío y usa "Enviar a los que faltan" mañana, o cambia a tu cuenta de Gmail.`
        );
        i--;
        continue;
      }

      // Sin cupo diario en la cuenta de Gmail propia: pausar en vez de gastar intentos que Gmail rechazaría
      const quota = gmailAccount
        ? summarizeDailyQuota(loadSendLog(gmailAccount), Date.now(), gmailDailyLimit(gmailAccount))
        : null;
      if (quota && quota.remaining <= 0) {
        isPausedRef.current = true;
        setRunStatus('paused');
        setAutoPauseReason(
          `Llegaste al límite aproximado de ${quota.limit} correos por día de tu cuenta de Gmail${
            quota.nextReleaseAt ? ` (se libera cupo desde el ${formatDateTime(quota.nextReleaseAt)})` : ''
          }. Puedes dejarlo en pausa y pulsar Reanudar más tarde, o detenerlo y usar "Enviar a los que faltan" otro día.`
        );
        i--;
        continue;
      }

      const rec = targets[i];
      const targetEmail = rec.email!.trim();
      const base = { recipientId: rec.id, name: rec.name || targetEmail, email: targetEmail };

      setRunProgress({ current: i + 1, total: targets.length });
      setCurrentRecipientName(rec.name ? `${rec.name} (${targetEmail})` : targetEmail);

      // Se marca antes de enviar: si la página se cierra a mitad, queda como "sin confirmar"
      setRecord({ ...base, status: 'sending' });

      let result = await sendOne(rec);
      if (!result.ok && !isCancelledRef.current) {
        await wait(RETRY_DELAY_MS);
        result = await sendOne(rec);
      }

      setRecord({
        ...base,
        status: result.ok ? 'sent' : 'error',
        errorMessage: result.ok ? undefined : result.error,
        sentAt: new Date().toISOString(),
      });
      if (result.ok && gmailAccount) setSendLog(recordSentEmail(gmailAccount));

      consecutiveFailures = result.ok ? 0 : consecutiveFailures + 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        consecutiveFailures = 0;
        isPausedRef.current = true;
        setRunStatus('paused');
        setAutoPauseReason(
          `Pausamos el envío porque fallaron ${MAX_CONSECUTIVE_FAILURES} correos seguidos. Último error: ${
            result.error || 'desconocido'
          }. Espera unos minutos y pulsa Reanudar.`
        );
      }

      if (i < targets.length - 1) {
        await wait(SEND_DELAY_MS);
      }
    }

    setRunStatus('idle');
    setCurrentRecipientName(undefined);
    await flushHistory();
  };

  // Las acciones irreversibles abren una confirmación con el detalle (ver ConfirmDialog más abajo)
  const handleStartMassEmail = () => {
    if (!ensureValidConfig()) return;
    if (recipientsWithEmail.length === 0) return;
    setPendingAction({ kind: 'start', targets: recipientsWithEmail });
  };

  const handleRetryUnsent = () => {
    if (!campaignRef.current || !ensureValidConfig()) return;
    setPendingAction({ kind: 'retry', targets: getUnsentRecipients(campaignRef.current) });
  };

  const startCampaign = (targets: Recipient[]) => {
    const now = new Date().toISOString();
    commitCampaign({
      id: `camp_${Date.now()}`,
      startedAt: now,
      updatedAt: now,
      subject: config.subject,
      recipients: targets,
      records: {},
    });
    setResultsFilter('all');
    void linkHistory(targets);
    runSend(targets);
  };

  const handleConfirmPending = async () => {
    const action = pendingAction;
    setPendingAction(null);
    if (!action) return;
    if (action.kind !== 'new') {
      const senderProblem = await ensureSenderReady();
      if (senderProblem) {
        setTestFeedback({ type: 'error', text: senderProblem });
        return;
      }
    }
    if (action.kind === 'start') startCampaign(action.targets);
    else if (action.kind === 'retry') {
      // Un envío recuperado de antes de iniciar sesión todavía no tiene lote en el historial
      if (!campaignRef.current?.historyBatchId) void linkHistory(campaignRef.current?.recipients ?? action.targets);
      runSend(action.targets);
    }
    else {
      commitCampaign(null);
      setAutoPauseReason(null);
    }
  };

  const handleCancelSend = () => {
    isCancelledRef.current = true;
  };

  const handleTogglePause = async () => {
    // Al reanudar con el Gmail propio, renovar el permiso dentro de este clic por si venció
    if (isPausedRef.current) {
      const senderProblem = await ensureSenderReady();
      if (senderProblem) {
        setAutoPauseReason(senderProblem);
        return;
      }
    }
    isPausedRef.current = !isPausedRef.current;
    if (!isPausedRef.current) setAutoPauseReason(null);
    setRunStatus(isPausedRef.current ? 'paused' : 'sending');
  };

  const handleNewCampaign = () => {
    const unsent = campaignRef.current ? getUnsentRecipients(campaignRef.current).length : 0;
    if (unsent > 0) {
      setPendingAction({ kind: 'new', unsent });
      return;
    }
    commitCampaign(null);
    setAutoPauseReason(null);
  };

  const handleDownloadCsvReport = () => {
    if (!campaign) return;
    const csvContent = buildDeliveryReportCsv(getCampaignRecords(campaign));
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    triggerDownload(blob, `${copy.reportPrefix}_${Date.now()}.csv`);
  };

  const summary = campaign ? summarizeCampaign(campaign) : null;
  const unsentCount = summary ? summary.failed + summary.unconfirmed + summary.pending : 0;
  const isRunning = runStatus !== 'idle';
  // Mientras se envía, "sin confirmar" es el correo en curso: no es un fallo todavía
  const sendingNow = summary && isRunning ? summary.unconfirmed : 0;
  const failedCount = summary ? summary.failed + (isRunning ? 0 : summary.unconfirmed) : 0;
  // Cupo que corresponde a la cuenta elegida: el de Uniautomate lo lleva el servidor; el de Gmail propio, este navegador
  const gmailQuota = gmailAccount ? summarizeDailyQuota(sendLog, Date.now(), gmailDailyLimit(gmailAccount)) : null;
  const remainingToday =
    senderMode === 'app' ? appQuota?.remaining ?? Infinity : gmailQuota?.remaining ?? Infinity;
  const pendingCount = pendingAction && pendingAction.kind !== 'new' ? pendingAction.targets.length : 0;
  const campaignRecords = campaign ? getCampaignRecords(campaign) : [];
  const filteredRecords = campaignRecords.filter((r) => {
    if (resultsFilter === 'sent') return r.status === 'sent';
    if (resultsFilter === 'failed') return r.status === 'error' || (!isRunning && r.status === 'sending');
    if (resultsFilter === 'pending') return r.status === 'pending';
    return true;
  });
  const formatDateTime = (date: string | number) =>
    new Date(date).toLocaleString('es-PE', { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <div className={variant === 'certificates' ? 'mt-8 pt-8 border-t border-slate-200 space-y-6' : 'space-y-6'}>
      {/* Header de la sección de correo */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-[#0F2E2B]">{copy.title}</h3>
          <p className="text-sm text-slate-600">{copy.subtitle}</p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            leftIcon={<Settings className="w-4 h-4" />}
            onClick={() => setIsConfigOpen(!isConfigOpen)}
          >
            {isConfigOpen ? 'Ocultar mensaje' : 'Editar mensaje'}
          </Button>
        </div>
      </div>

      {/* Configuración desplegable */}
      {isConfigOpen && (
        <Card className="p-5 space-y-4 animate-fadeIn">
          <div className="flex items-center justify-between">
            <span className="text-base font-bold text-[#0F2E2B]">Mensaje</span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
            {/* Columna Izquierda: Remitente y Asunto */}
            <div className="space-y-3.5">
              <div className="space-y-1">
                <label htmlFor="email-sender" className="text-sm font-semibold text-[#0F2E2B]">
                  Nombre del remitente
                </label>
                <input
                  id="email-sender"
                  type="text"
                  value={config.senderName}
                  onChange={(e) => setConfig({ ...config, senderName: e.target.value })}
                  placeholder={copy.senderPlaceholder}
                  className="w-full text-sm rounded-[6px] border border-slate-300 bg-white px-3 py-2 text-[#0F2E2B] focus:ring-2 focus:ring-[#208077] focus:border-[#208077]"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="email-subject" className="text-sm font-semibold text-[#0F2E2B]">
                  Asunto
                </label>
                <input
                  id="email-subject"
                  type="text"
                  value={config.subject}
                  onChange={(e) => setConfig({ ...config, subject: e.target.value })}
                  placeholder={copy.subjectPlaceholder}
                  className="w-full text-sm rounded-[6px] border border-slate-300 bg-white px-3 py-2 text-[#0F2E2B] focus:ring-2 focus:ring-[#208077] focus:border-[#208077]"
                />
                <span className="text-xs text-slate-500 block pt-0.5">
                  Variables disponibles: <code className="text-slate-600 font-semibold">{'{nombre}'}</code>, <code className="text-slate-600 font-semibold">{'{correo}'}</code> y columnas del Excel.
                </span>
              </div>

              {allowsImage && (
                <div>
                  <InlineImageField image={inlineImage} onChange={setInlineImage} disabled={runStatus === 'sending'} />
                  {imageNotSaved && inlineImage && (
                    <p className="text-xs text-amber-700 pt-1">
                      La imagen no se pudo guardar en este navegador: si recargas la página, tendrás que volver a añadirla.
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Columna Derecha: Mensaje del Correo */}
            <div className="space-y-1 flex flex-col">
              <div className="flex items-center justify-between flex-wrap gap-2 pb-0.5">
                <label htmlFor="email-body" className="text-sm font-semibold text-[#0F2E2B]">
                  Mensaje
                </label>
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-slate-400 font-medium mr-0.5 hidden sm:inline">Insertar:</span>
                  <button
                    type="button"
                    onClick={() => insertVariable('nombre')}
                    className="text-xs font-semibold text-[#208077] bg-white hover:bg-[#f0faf9] border border-[#b2e5df] px-2 py-0.5 rounded-md transition-colors cursor-pointer"
                    title="Insertar {nombre} en la posición del cursor"
                  >
                    + {'{nombre}'}
                  </button>
                  <button
                    type="button"
                    onClick={() => insertVariable('correo')}
                    className="text-xs font-semibold text-[#208077] bg-white hover:bg-[#f0faf9] border border-[#b2e5df] px-2 py-0.5 rounded-md transition-colors cursor-pointer"
                    title="Insertar {correo} en la posición del cursor"
                  >
                    + {'{correo}'}
                  </button>
                  {extraVariables.map((varName) => (
                    <button
                      key={varName}
                      type="button"
                      onClick={() => insertVariable(varName)}
                      className="text-xs font-semibold text-[#208077] bg-white hover:bg-[#f0faf9] border border-[#b2e5df] px-2 py-0.5 rounded-md transition-colors cursor-pointer"
                      title={`Insertar {${varName}} en la posición del cursor`}
                    >
                      + {`{${varName}}`}
                    </button>
                  ))}
                  <div className="h-3.5 w-px bg-slate-200 mx-0.5" />
                  <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setEmailViewMode('write')}
                      className={`px-2 py-0.5 rounded-md font-medium transition-colors cursor-pointer ${
                        emailViewMode === 'write'
                          ? 'bg-[#208077] text-white font-semibold'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Escribir
                    </button>
                    <button
                      type="button"
                      onClick={() => setEmailViewMode('preview')}
                      className={`px-2 py-0.5 rounded-md font-medium transition-colors cursor-pointer flex items-center gap-1 ${
                        emailViewMode === 'preview'
                          ? 'bg-[#208077] text-white font-semibold'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <Eye className="w-3 h-3" />
                      Vista previa
                    </button>
                  </div>
                </div>
              </div>

              {emailViewMode === 'write' ? (
                <>
                  <textarea
                    id="email-body"
                    ref={textareaRef}
                    rows={7}
                    value={config.htmlBody}
                    onChange={(e) => setConfig({ ...config, htmlBody: e.target.value })}
                    placeholder={copy.bodyPlaceholder}
                    className="w-full flex-1 min-h-[175px] text-sm font-sans rounded-[6px] border border-slate-300 bg-white p-3 text-slate-900 focus:ring-2 focus:ring-[#208077] focus:border-[#208077] resize-y leading-relaxed"
                  />
                  <span className="text-xs text-slate-500 leading-snug pt-0.5">
                    Escribe texto normal; los saltos de línea se respetan al enviar.
                  </span>
                </>
              ) : (
                <div className="w-full min-h-[195px] rounded-[6px] border border-slate-200 bg-white p-4 text-xs flex flex-col justify-between animate-fadeIn">
                  <div className="space-y-3">
                    <div className="border-b border-slate-100 pb-2 text-xs text-slate-500 space-y-1">
                      <p>
                        <strong className="text-slate-700">De:</strong> {config.senderName || copy.senderPlaceholder}
                      </p>
                      <p>
                        <strong className="text-slate-700">Asunto:</strong>{' '}
                        {interpolateEmailVariables(
                          config.subject,
                          recipients.length > 0
                            ? recipients[0]
                            : { id: 's', rowNumber: 1, name: 'Jeanpier Robles', email: 'jeanpier@uni.pe', extra: {}, issues: [] }
                        )}
                      </p>
                    </div>
                    <div
                      className="text-xs text-slate-800 leading-relaxed font-sans"
                      dangerouslySetInnerHTML={{
                        __html: (() => {
                          const previewBody = ensureHtmlEmailBody(
                            interpolateEmailVariables(
                              config.htmlBody,
                              recipients.length > 0
                                ? recipients[0]
                                : { id: 's', rowNumber: 1, name: 'Jeanpier Robles', email: 'jeanpier@uni.pe', extra: {}, issues: [] },
                              { escapeForHtml: true }
                            )
                          );
                          return inlineImage
                            ? withInlineImage(previewBody, inlineImage, inlineImageDataUrl(inlineImage))
                            : previewBody;
                        })(),
                      }}
                    />
                  </div>
                  {buildAttachment && (
                    <div className="mt-3 pt-2.5 border-t border-slate-100 flex items-center gap-2 text-xs text-slate-600 bg-slate-50 p-2 rounded-lg">
                      <Paperclip className="w-3.5 h-3.5 text-[#208077]" />
                      <span className="font-semibold text-slate-800">Archivo adjunto:</span>
                      <span className="font-mono text-slate-500 truncate">
                        Certificado - {recipients.length > 0 ? recipients[0].name : 'Destinatario'}.pdf
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </Card>
      )}

      {auth.status === 'loading' ? (
        <p className="text-sm text-slate-600">Cargando…</p>
      ) : (
        <>
          <SenderPicker
            mode={senderMode}
            onChange={setSenderMode}
            allowed={SENDER_OPTIONS}
            gmail={gmail}
            disabled={isRunning}
            appQuota={appQuota}
            gmailQuota={gmailQuota}
            formatDateTime={formatDateTime}
          />

          {senderMode && (
          <>
          {/* Grid de 2 bloques en paralelo: Prueba Individual vs Envío Masivo */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
            {/* Bloque Izquierdo: Prueba Individual */}
            <Card className="p-5 sm:p-6 border border-slate-200 flex flex-col justify-between gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2.5">
                  <h4 className="text-base font-bold text-slate-900">Primero, envíate una prueba</h4>
                  {testSentTo && (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#208077]">
                      <CheckCircle2 className="w-4 h-4" /> Prueba enviada
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500">
                  {copy.testDescription}
                </p>
              </div>

              <div className="space-y-3 pt-2">
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="email"
                    value={testEmail}
                    onChange={(e) => setTestEmail(e.target.value)}
                    placeholder="tu.correo@ejemplo.com"
                    className="flex-1 text-xs rounded-[6px] border border-slate-300 bg-slate-50/50 px-3 py-2.5 text-slate-900 focus:bg-white focus:ring-2 focus:ring-[#208077] focus:border-[#208077]"
                  />
                  <Button
                    variant={testSentTo ? 'outline' : 'primary'}
                    size="md"
                    isLoading={isSendingTest}
                    leftIcon={<Send className="w-3.5 h-3.5" />}
                    onClick={handleSendTestEmail}
                    className="shrink-0"
                  >
                    Enviar prueba
                  </Button>
                </div>

                {testFeedback && (
                  <div
                    className={`p-3 rounded-[6px] text-xs flex items-center justify-between gap-2 animate-fadeIn border ${
                      testFeedback.type === 'success'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : 'bg-rose-50 text-rose-800 border-rose-200'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {testFeedback.type === 'success' ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      ) : (
                        <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                      )}
                      <span className="leading-snug text-xs">{testFeedback.text}</span>
                    </div>
                    {testFeedback.type === 'error' && !isConfigOpen && (
                      <button
                        type="button"
                        onClick={() => setIsConfigOpen(true)}
                        className="font-semibold bg-rose-200/80 hover:bg-rose-300 text-rose-950 px-2.5 py-1 rounded-lg transition-colors cursor-pointer text-xs shrink-0"
                      >
                        Configurar
                      </button>
                    )}
                  </div>
                )}
              </div>
            </Card>

            {/* Bloque Derecho: Envío Masivo */}
            <Card className="p-5 sm:p-6 border border-slate-200 flex flex-col justify-between gap-4">
              {!campaign && (
                <>
                  <div className="space-y-1.5">
                    <h4 className="text-base font-bold text-slate-900">{copy.massTitle}</h4>
                    <p className="text-xs text-slate-500">
                      {recipientsWithEmail.length} de {recipients.length} personas tienen correo electrónico asignado.
                    </p>
                  </div>

                  <div className="pt-2">
                    <Button
                      variant={testSentTo ? 'primary' : 'outline'}
                      size="md"
                      leftIcon={<Send className="w-4 h-4" />}
                      onClick={handleStartMassEmail}
                      disabled={recipientsWithEmail.length === 0 || (senderMode === 'gmail' && !gmail.account)}
                      className="w-full justify-center"
                    >
                      {copy.massButton(recipientsWithEmail.length)}
                    </Button>
                  </div>
                </>
              )}

              {campaign && summary && (
                <div className="space-y-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="text-sm font-bold text-slate-900">
                        {runStatus === 'sending'
                          ? copy.sending
                          : runStatus === 'paused'
                          ? 'Envío en pausa'
                          : unsentCount === 0
                          ? '¡Envío completado!'
                          : 'Envío incompleto'}
                      </h4>
                      <p className="text-xs text-slate-500 truncate">
                        Iniciado el {formatDateTime(campaign.startedAt)}
                      </p>
                    </div>
                    <span className="font-bold text-[#208077] text-xs shrink-0">
                      {summary.sent} de {summary.total} enviados
                    </span>
                  </div>

                  <ProgressBar
                    progress={summary.total > 0 ? (summary.sent / summary.total) * 100 : 0}
                    label={
                      isRunning
                        ? `Lote actual: ${runProgress.current} de ${runProgress.total}`
                        : `${summary.sent} enviados, ${failedCount} fallidos, ${summary.pending} pendientes`
                    }
                  />

                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge variant="success" size="sm">{summary.sent} enviados</Badge>
                    {failedCount > 0 && (
                      <Badge variant="error" size="sm">{failedCount} fallidos</Badge>
                    )}
                    {sendingNow > 0 && (
                      <Badge variant="neutral" size="sm">{sendingNow} enviando</Badge>
                    )}
                    {summary.pending > 0 && (
                      <Badge variant="neutral" size="sm">{summary.pending} pendientes</Badge>
                    )}
                  </div>

                  {isRunning && currentRecipientName && (
                    <p className="text-xs text-slate-500 tabular-nums truncate">{currentRecipientName}</p>
                  )}

                  {isRunning && (
                    <p className="text-xs text-slate-500 leading-snug">
                      Mantén esta pestaña abierta y visible. El progreso se guarda después de cada correo.
                    </p>
                  )}

                  {autoPauseReason && (
                    <div className="p-3 rounded-[6px] bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-start gap-2 animate-fadeIn">
                      <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <span className="leading-snug">{autoPauseReason}</span>
                    </div>
                  )}

                  {!isRunning && wasRestored && unsentCount > 0 && (
                    <div className="p-3 rounded-[6px] bg-sky-50 border border-sky-200 text-sky-900 text-xs flex items-start gap-2 animate-fadeIn">
                      <History className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
                      <span className="leading-snug">
                        Recuperamos tu envío anterior (último avance: {formatDateTime(campaign.updatedAt)}).
                        Puedes continuar con las personas a las que aún no les llegó.
                      </span>
                    </div>
                  )}

                  {!isRunning && summary.unconfirmed > 0 && (
                    <p className="text-xs text-amber-700 leading-snug">
                      {summary.unconfirmed === 1 ? '1 correo quedó' : `${summary.unconfirmed} correos quedaron`} sin
                      confirmar porque la página se cerró mientras se enviaba. Se incluirá en el reintento, así que esa
                      persona podría recibirlo dos veces.
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
                    {isRunning ? (
                      <>
                        <Button
                          variant="outline"
                          size="sm"
                          leftIcon={runStatus === 'paused' ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                          onClick={handleTogglePause}
                        >
                          {runStatus === 'paused' ? 'Reanudar' : 'Pausar'}
                        </Button>
                        <Button variant="danger" size="sm" onClick={handleCancelSend}>
                          Detener
                        </Button>
                      </>
                    ) : (
                      <>
                        {unsentCount > 0 && (
                          <Button
                            variant="primary"
                            size="sm"
                            leftIcon={<RotateCcw className="w-3.5 h-3.5" />}
                            onClick={handleRetryUnsent}
                            className="flex-1 justify-center"
                          >
                            Enviar a los {unsentCount} que faltan
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          leftIcon={<Download className="w-3.5 h-3.5" />}
                          onClick={handleDownloadCsvReport}
                        >
                          Reporte CSV
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={handleNewCampaign}
                          className="text-slate-500 hover:text-slate-900"
                        >
                          Nuevo envío
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </Card>
          </div>
          </>
          )}
        </>
      )}

      {/* Detalle por persona: a quién le llegó y a quién no */}
      {campaign && summary && (
        <Card className="p-5 sm:p-6 border border-slate-200 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h4 className="text-sm font-bold text-slate-900">Detalle del envío por persona</h4>
            <div className="inline-flex flex-wrap rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
              {([
                ['all', `Todos (${summary.total})`],
                ['sent', `Enviados (${summary.sent})`],
                ['failed', `Fallidos (${failedCount})`],
                ['pending', `Pendientes (${summary.pending})`],
              ] as [ResultsFilter, string][]).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setResultsFilter(key)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    resultsFilter === key
                      ? 'bg-white text-slate-900 font-semibold'
                      : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-auto rounded-[6px] border border-slate-200 max-h-80">
            <table className="min-w-full divide-y divide-slate-200 text-xs">
              <thead className="bg-slate-50 text-slate-600 font-semibold sticky top-0">
                <tr>
                  <th className="px-3 py-2 text-left w-10">#</th>
                  <th className="px-3 py-2 text-left">Nombre</th>
                  <th className="px-3 py-2 text-left">Correo</th>
                  <th className="px-3 py-2 text-left">Estado</th>
                  <th className="px-3 py-2 text-left">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {filteredRecords.map((r, idx) => (
                    <tr key={r.recipientId}>
                      <td className="px-3 py-1.5 text-slate-400 tabular-nums text-xs">{idx + 1}</td>
                      <td className="px-3 py-1.5 text-slate-800 truncate max-w-[180px]">{r.name}</td>
                      <td className="px-3 py-1.5 text-slate-600 truncate max-w-[220px]">{r.email}</td>
                      <td className="px-3 py-1.5">
                        <Badge variant={STATUS_BADGE[r.status]} size="sm">
                          {r.status === 'sending' && isRunning ? 'Enviando…' : STATUS_LABEL[r.status]}
                        </Badge>
                      </td>
                      <td className="px-3 py-1.5 text-rose-600 text-xs max-w-[260px] truncate" title={r.errorMessage}>
                        {r.errorMessage || ''}
                      </td>
                    </tr>
                ))}
                {filteredRecords.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                      No hay personas en esta categoría.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <ConfirmDialog
        isOpen={pendingAction !== null}
        title={
          pendingAction?.kind === 'new'
            ? '¿Empezar un envío nuevo?'
            : `¿Enviar a ${pendingCount} ${pendingCount === 1 ? 'persona' : 'personas'}?`
        }
        confirmLabel={
          pendingAction?.kind === 'new'
            ? 'Borrar registro y empezar'
            : `Enviar a ${pendingCount} ${pendingCount === 1 ? 'persona' : 'personas'}`
        }
        tone={pendingAction?.kind === 'new' ? 'danger' : 'primary'}
        onConfirm={handleConfirmPending}
        onCancel={() => setPendingAction(null)}
      >
        {pendingAction?.kind === 'new' && (
          <p className="text-slate-600">
            Aún {pendingAction.unsent === 1 ? 'hay 1 persona' : `hay ${pendingAction.unsent} personas`} sin enviar. Se
            borrará el registro de este envío y no podrás reintentarlo.
          </p>
        )}
        {pendingAction && pendingAction.kind !== 'new' && pendingAction.targets[0] && (
          <SendSummary
            targets={pendingAction.targets}
            config={config}
            attachmentLabel={copy.attachmentLabel}
            imageLabel={
              inlineImage
                ? `${inlineImage.filename} · ${inlineImage.position === 'top' ? 'arriba' : 'debajo'} del texto`
                : undefined
            }
            testSentTo={testSentTo}
            remainingQuota={remainingToday}
            senderAddress={senderMode === 'gmail' ? gmail.account ?? undefined : undefined}
          />
        )}
      </ConfirmDialog>
    </div>
  );
};

/** Resumen de lo que se va a enviar, con el correo de la primera persona tal como lo recibirá. */
const SendSummary: React.FC<{
  targets: Recipient[];
  config: EmailConfig;
  attachmentLabel: string;
  /** Imagen dentro del mensaje, si hay */
  imageLabel?: string;
  testSentTo: string | null;
  remainingQuota: number;
  /** Cuenta de Gmail propia; sin ella se envía desde el Gmail de Uniautomate */
  senderAddress?: string;
}> = ({ targets, config, attachmentLabel, imageLabel, testSentTo, remainingQuota, senderAddress }) => {
  const first = targets[0];
  const body = interpolateEmailVariables(config.htmlBody, first, { escapeForHtml: false });
  const rows: [string, string][] = [
    ['Para', `${targets.length} ${targets.length === 1 ? 'persona' : 'personas'}, empezando por ${first.name || first.email}`],
    [
      'Remitente',
      senderAddress
        ? `${config.senderName || senderAddress} · desde ${senderAddress}`
        : `${config.senderName || 'Uniautomate'} · desde el Gmail de Uniautomate`,
    ],
    ['Asunto', interpolateEmailVariables(config.subject, first)],
  ];
  if (imageLabel) rows.push(['Imagen', imageLabel]);
  if (attachmentLabel) rows.push(['Adjunto', attachmentLabel]);

  return (
    <div className="space-y-4">
      <dl className="border-t border-[#0F2E2B]/12">
        {rows.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[6.5rem_1fr] gap-3 border-b border-[#0F2E2B]/12 py-2">
            <dt className="text-xs font-semibold uppercase leading-5 tracking-[0.08em] [font-stretch:80%] text-[#208077]">
              {label}
            </dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <div>
        <p className="text-xs font-semibold text-slate-600">Así lo recibirá {first.name || first.email}:</p>
        <p className="mt-1.5 max-h-36 overflow-auto whitespace-pre-line rounded-[6px] border border-[#0F2E2B]/12 bg-slate-50 p-3 text-sm leading-relaxed">
          {body}
        </p>
      </div>
      {testSentTo ? (
        <p className="flex items-center gap-1.5 text-sm text-[#208077]">
          <CheckCircle2 className="h-4 w-4 shrink-0" /> Ya te enviaste una prueba a {testSentTo}.
        </p>
      ) : (
        <p className="flex items-start gap-1.5 text-sm text-amber-800">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> Aún no te enviaste una prueba con este mensaje.
        </p>
      )}
      {targets.length > remainingQuota && (
        <p className="flex items-start gap-1.5 text-sm text-amber-800">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          Hoy te quedan {remainingQuota} envíos: se enviarán {remainingQuota} y el resto quedará pendiente para cuando se
          libere el cupo.
        </p>
      )}
    </div>
  );
};

const SenderPicker: React.FC<{
  mode: SenderMode | null;
  onChange: (mode: SenderMode) => void;
  /** Opciones que se muestran */
  allowed: SenderMode[];
  gmail: ReturnType<typeof useGmailSender>;
  disabled: boolean;
  appQuota: { limit: number; remaining: number } | null;
  gmailQuota: { limit: number; sent: number; remaining: number; nextReleaseAt?: number } | null;
  formatDateTime: (date: number) => string;
}> = ({ mode, onChange, allowed, gmail, disabled, appQuota, gmailQuota, formatDateTime }) => {
  const allOptions: { value: SenderMode; title: string; detail: string }[] = [
    {
      value: 'app',
      title: 'Desde la cuenta de Uniautomate',
      detail: appQuota
        ? `No configuras nada. Hasta ${appQuota.limit} correos por día para cada persona.`
        : 'No configuras nada. Tiene un límite de correos por día para cada persona.',
    },
    {
      value: 'gmail',
      title: 'Desde tu cuenta de Gmail',
      detail:
        'Salen de tu bandeja, con tu nombre. Gmail permite unos 500 por día en una cuenta personal y unos 2000 en una institucional (Google Workspace).',
    },
  ];
  const options = allOptions.filter((o) => allowed.includes(o.value));
  const single = options.length === 1;

  // Barra de cupo de la opción elegida
  let quota: { used: number; limit: number; remaining: number; note: string } | null = null;
  if (mode === 'app' && appQuota) {
    quota = {
      used: appQuota.limit - appQuota.remaining,
      limit: appQuota.limit,
      remaining: appQuota.remaining,
      note: 'Se renueva cada día a medianoche (hora de Lima).',
    };
  } else if (mode === 'gmail' && gmailQuota) {
    quota = {
      used: gmailQuota.sent,
      limit: gmailQuota.limit,
      remaining: gmailQuota.remaining,
      note: `Aproximado: cuenta lo enviado desde este navegador en las últimas 24 h; el límite real lo pone Gmail.${
        gmailQuota.nextReleaseAt ? ` Próximo cupo libre: ${formatDateTime(gmailQuota.nextReleaseAt)}.` : ''
      }`,
    };
  }
  const percent = quota && quota.limit > 0 ? Math.min(100, (quota.used / quota.limit) * 100) : 0;

  return (
    <Card className="p-0">
      <fieldset disabled={disabled} className="disabled:opacity-60">
        <legend className="block w-full border-b border-[#0F2E2B]/[0.08] px-4 pt-4 pb-3 sm:px-5">
          <span className="block text-base font-bold text-[#0F2E2B]">
            {single ? 'Cuenta de envío' : '¿Desde qué cuenta quieres enviar los correos?'}
          </span>
          {!mode && !single && <span className="mt-0.5 block text-sm font-normal text-slate-600">Elige una opción para continuar.</span>}
        </legend>
        <div className="divide-y divide-[#0F2E2B]/[0.08]">
          {options.map((option) => (
            <label
              key={option.value}
              className={`flex cursor-pointer items-start gap-3 px-4 py-3 sm:px-5 ${
                mode === option.value ? 'bg-[#F4F8F7]' : 'hover:bg-[#F4F8F7]/60'
              }`}
            >
              <input
                type="radio"
                name="email-sender-mode"
                value={option.value}
                checked={mode === option.value}
                onChange={() => onChange(option.value)}
                // Con una sola opción no hay nada que elegir: el círculo sobra (queda para lectores de pantalla)
                className={single ? 'sr-only' : 'mt-1 h-4 w-4 accent-[#208077]'}
              />
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-[#0F2E2B]">{option.title}</span>
                <span className="block text-sm text-slate-600">{option.detail}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {mode === 'gmail' && (
        <div className="space-y-2 border-t border-[#0F2E2B]/[0.08] px-4 py-4 sm:px-5">
          {!gmail.available ? (
            <p className="text-sm text-slate-600">Enviar con tu propia cuenta no está configurado en este sitio.</p>
          ) : gmail.account ? (
            <div className="space-y-1 text-sm">
              <p className="min-w-0 break-words text-slate-600">
                Los correos saldrán de <strong className="font-semibold text-[#0F2E2B]">{gmail.account}</strong>
              </p>
              <button type="button" onClick={() => gmail.connect(true)} disabled={disabled || gmail.connecting} className="font-semibold text-[#208077] underline underline-offset-2 disabled:opacity-50 cursor-pointer">
                ¿Quieres enviar desde otra cuenta?
              </button>
            </div>
          ) : (
            <>
              {gmail.preferredAccount && (
                <p className="min-w-0 break-words text-sm text-slate-600">
                  Los correos saldrán de <strong className="font-semibold text-[#0F2E2B]">{gmail.preferredAccount}</strong>
                </p>
              )}
              <Button size="sm" onClick={() => gmail.connect()} isLoading={gmail.connecting || !gmail.ready} disabled={disabled}>
                {gmail.preferredAccount ? 'Permitir envío desde Gmail' : 'Conectar cuenta de Gmail'}
              </Button>
              {gmail.preferredAccount && (
                <button
                  type="button"
                  onClick={() => gmail.connect(true)}
                  disabled={disabled || gmail.connecting}
                  className="block text-sm font-semibold text-[#208077] underline underline-offset-2 disabled:opacity-50 cursor-pointer"
                >
                  ¿Quieres enviar desde otra cuenta? Por ejemplo, la institucional
                </button>
              )}
              <p className="text-xs text-slate-600">
                Si Google avisa que la app no está verificada, pulsa «Configuración avanzada» y continúa.
              </p>
            </>
          )}
          {gmail.error && (
            <p role="alert" className="flex items-start gap-1.5 text-sm text-rose-700">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              {gmail.error}
            </p>
          )}
          {gmail.tabUrl && <ConnectInTabLink url={gmail.tabUrl} keeps="tu lista y tu mensaje" />}
        </div>
      )}

      {quota && (
        <div className="space-y-2 border-t border-[#0F2E2B]/[0.08] px-4 py-4 sm:px-5">
          <p className="text-sm text-[#0F2E2B]">
            Hoy te quedan{' '}
            <strong className={`tabular-nums ${quota.remaining === 0 ? 'text-rose-700' : 'text-[#208077]'}`}>
              {quota.remaining}
            </strong>{' '}
            de <span className="tabular-nums">{quota.limit}</span> correos
          </p>
          <div
            className="h-2 overflow-hidden rounded-full bg-[#E7F1EF]"
            role="progressbar"
            aria-label="Cupo de correos usado hoy"
            aria-valuemin={0}
            aria-valuemax={quota.limit}
            aria-valuenow={quota.used}
          >
            <div
              className={`h-full rounded-full transition-all duration-500 ${
                percent >= 90 ? 'bg-rose-500' : percent >= 70 ? 'bg-amber-500' : 'bg-[#208077]'
              }`}
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="text-xs text-slate-600">{quota.note}</p>
        </div>
      )}
    </Card>
  );
};
