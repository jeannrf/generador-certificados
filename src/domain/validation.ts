import { Recipient, Issue, FieldBox } from './types';
import { cleanString, replaceTokens, transformTextCase } from './normalization';
import { measureBrowserTextWidth, calculateOptimalFontSize } from './layout';
import { fieldFontVariant } from './fonts';

// La misma regla que aplica /api/send-email (api/_lib/emailGuard.ts): lo que aquí pasa, el servidor lo acepta
const EMAIL_REGEX = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

export interface ValidationOptions {
  field?: FieldBox;
  templateWidthPt?: number;
  /** Si es false, un nombre vacío no se considera error (envío de correos simples). Por defecto true. */
  requireName?: boolean;
  /** Si es true, cada fila debe tener un correo electrónico. Por defecto false. */
  requireEmail?: boolean;
  /** Campos adicionales (curso, fecha…): se avisa si su columna viene vacía en una fila. */
  extraFields?: FieldBox[];
}

/**
 * Valida y genera los issues correspondientes para una lista de filas de destinatarios.
 */
export function validateRecipients(
  rawRows: Array<{
    id?: string;
    name: string;
    email?: string;
    extra?: Record<string, string>;
    customField?: Partial<FieldBox>;
  }>,
  options?: ValidationOptions
): Recipient[] {
  const seenNames = new Set<string>();
  const seenEmails = new Set<string>();

  const baseField = options?.field;
  const templateWidthPt = options?.templateWidthPt || 841.89;
  const requireName = options?.requireName ?? true;
  const requireEmail = options?.requireEmail ?? false;
  const columnFields = (options?.extraFields ?? []).filter((f) => f.source.type === 'column');

  return rawRows.map((row, index) => {
    const rowNumber = index + 1;
    const issues: Issue[] = [];
    const cleanedName = cleanString(row.name || '');
    const cleanedEmail = row.email ? cleanString(row.email) : undefined;
    const field = baseField
      ? (row.customField ? { ...baseField, ...row.customField } : baseField)
      : undefined;

    // 1. Validación de nombre
    if (!cleanedName) {
      if (requireName) {
        issues.push({
          severity: 'error',
          code: 'EMPTY_NAME',
          message: 'El nombre está vacío',
        });
      }
    } else {
      // Advertencia si el nombre no cabe en el recuadro delimitado
      if (field) {
        const transformedText = transformTextCase(cleanedName, field.textCase);
        const boxWidthPt = field.width * templateWidthPt;
        const targetWidthPt = Math.max(10, boxWidthPt - 8);

        const variant = fieldFontVariant(field);
        const fontWeight = variant.weight;
        const fontStyle = variant.italic ? 'italic' : 'normal';
        const textWidthAtSize = measureBrowserTextWidth(
          transformedText,
          field.maxFontSize,
          field.fontFamily,
          fontWeight,
          fontStyle
        );

        if (textWidthAtSize > targetWidthPt) {
          const optimal = calculateOptimalFontSize(
            transformedText,
            field.maxFontSize,
            field.minFontSize || 14,
            targetWidthPt,
            (t, sz) => measureBrowserTextWidth(t, sz, field.fontFamily, fontWeight, fontStyle)
          );

          if (!optimal.fits) {
            issues.push({
              severity: 'warning',
              code: 'TEXT_OVERFLOW',
              message: `El nombre es muy largo y desborda el marco delimitado (incluso al tamaño mínimo de ${field.minFontSize || 14} pt)`,
            });
          } else {
            issues.push({
              severity: 'warning',
              code: 'TEXT_OVERFLOW',
              message: `Nombre largo: desborda ${field.maxFontSize} pt (se ajusta automáticamente a ${optimal.fontSize} pt)`,
            });
          }
        }
      }

      const lowerName = cleanedName.toLocaleLowerCase('es');
      if (seenNames.has(lowerName)) {
        issues.push({
          severity: 'warning',
          code: 'DUPLICATE',
          message: 'Nombre duplicado en la lista',
        });
      } else {
        seenNames.add(lowerName);
      }
    }

    // 2. Validación de correo (si está presente)
    if (!cleanedEmail && requireEmail) {
      issues.push({
        severity: 'error',
        code: 'EMPTY_EMAIL',
        message: 'El correo electrónico está vacío',
      });
    } else if (cleanedEmail) {
      if (!EMAIL_REGEX.test(cleanedEmail)) {
        // Para certificados el correo solo sirve para enviar: la persona igual recibe su PDF
        issues.push(
          requireEmail
            ? { severity: 'error', code: 'INVALID_EMAIL', message: 'Formato de correo electrónico inválido' }
            : {
                severity: 'warning',
                code: 'INVALID_EMAIL',
                message: 'Correo inválido: se genera su certificado, pero no se le enviará por correo',
              }
        );
      } else {
        const lowerEmail = cleanedEmail.toLowerCase();
        if (seenEmails.has(lowerEmail)) {
          issues.push({
            severity: 'warning',
            code: 'DUPLICATE_EMAIL',
            message: 'Correo duplicado en la lista',
          });
        } else {
          seenEmails.add(lowerEmail);
        }
      }
    }

    // 3. Campos adicionales que dependen de una columna
    for (const extraField of columnFields) {
      if (extraField.source.type !== 'column') continue;
      const column = extraField.source.column;
      if (!cleanString(row.extra?.[column] ?? '')) {
        issues.push({
          severity: 'warning',
          code: 'EMPTY_FIELD',
          message: `"${extraField.name}" quedará vacío (columna "${column}" sin dato)`,
        });
      }
    }

    return {
      id: row.id || `rec_${rowNumber}_${index}`,
      rowNumber,
      name: row.name !== undefined ? row.name : cleanedName,
      email: row.email !== undefined ? row.email : cleanedEmail,
      extra: row.extra || {},
      issues,
      customField: row.customField,
    };
  });
}

/**
 * Genera un nombre de archivo seguro para el certificado PDF según un patrón personalizable.
 * Ejemplo: "{nombre} - Certificado UNI.pdf" o "[nombre] - Certificado 2026.pdf"
 */
export function formatCertificateFileName(
  pattern: string,
  name: string,
  extra?: Record<string, string>
): string {
  let formatted = pattern?.trim() || '{nombre} - Certificado';
  const safeName = cleanString(name) || 'Sin Nombre';

  // Columnas adicionales de la lista; las vacías dejan su token sin reemplazar
  const extras = new Map<string, string>();
  for (const [key, val] of Object.entries(extra ?? {})) {
    const lower = key.toLowerCase();
    if (val && !extras.has(lower)) extras.set(lower, cleanString(val));
  }

  // Tokens {nombre}, [nombre], {name}, [name] y los de cada columna
  formatted = replaceTokens(formatted, (key) => {
    const lower = key.toLowerCase();
    return lower === 'nombre' || lower === 'name' ? safeName : extras.get(lower);
  });

  const sanitized = formatted
    .replace(/[/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\.pdf$/i, '')
    .trim()
    .slice(0, 100);

  return `${sanitized || safeName}.pdf`;
}

/**
 * Genera un nombre de archivo seguro para el certificado PDF.
 * Ejemplo: "Certificado - Juan Perez.pdf"
 */
export function generateSafeFileName(name: string, prefix = 'Certificado - '): string {
  return formatCertificateFileName(`${prefix}{nombre}`, name);
}
