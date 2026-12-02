# 04 · Historial y roadmap

Qué se construyó en cada fase y qué falta. Reemplaza a los antiguos planes por fase (Fase 1 MVP, Fase 2 correo, Fase 3 avanzado).

## Hecho

### Fase 1 — Certificados en ZIP
- Wizard de 5 pasos: plantilla → campos → lista → revisión → generación.
- Plantilla PDF, PNG o JPG; lista en CSV, XLSX, XLS o TXT con detección de columnas.
- Validación de filas (vacías, duplicadas, correos inválidos) y corrección en la revisión.
- Autoajuste del tamaño de letra para nombres largos.
- Descarga de un ZIP con un PDF por persona y nombres de archivo seguros.

### Fase 2 — Envío por correo
- Plantilla de correo con variables (`{nombre}`, `{correo}`, columnas del Excel y `{enlace}` con Drive).
- Envío de prueba, envío masivo con progreso, reintentos, reanudación y reporte CSV.
- Contador del cupo diario de Gmail.
- Se envía con la función `/api/send-email` de Vercel y una cuenta Gmail (ver ADR-011). El diseño inicial con un Google Apps Script por organizador se retiró.
- Servicio aparte "Correos" para envíos masivos sin certificado.

### Fase 3 — Funciones avanzadas
- **Plantillas multipágina** (1 a 5 páginas, PDF/PNG/JPG mezclados) con campos por página (ADR-009).
- **Varios campos de texto**: nombre (obligatorio), columnas de la lista o texto fijo.
- **Catálogo de ~100 fuentes** de Google Fonts con buscador, incrustadas de verdad en el PDF.
- **Editor**: deshacer/rehacer, atajos de teclado, centrar y restablecer.
- **QR único por certificado** que abre su PDF en el Google Drive del organizador (ADR-010, doc 12).
- Política de privacidad pública en `/privacidad.html`.
- Drive: carpeta privada y cada PDF compartido por separado.
- `/api/send-email` cerrado a la propia app (origen, validación y límite por IP).

### Fase 4 — Cuentas e historial (ADR-012)
- Inicio de sesión opcional con Google (Supabase Auth). Generar sigue sin pedir cuenta.
- Historial por cuenta (`#historial`): cada lote guarda la lista original y, por persona, si se generó su certificado (y por qué no), el enlace de su PDF en Drive y si le llegó el correo. Se descarga un Excel de resultados. No se guardan PDFs.
- Enviar correos exige cuenta. Se elige el remitente: el Gmail de Uniautomate (con cupo diario por usuario) o la propia cuenta de Gmail (permiso `gmail.send`), que puede ser la institucional.

### Retirado
- **PDF consolidado** (todos los certificados en un solo archivo): se quitó por poco uso; el ZIP y Drive cubren la necesidad.
- **Google Apps Script** como medio de envío (ver arriba).

## Pendiente

| Prioridad | Tema | Notas |
|---|---|---|
| Alta | Verificación de Google para `gmail.send` | Hasta aprobarla: aviso de app no verificada, máximo 100 usuarios y bloqueo en algunas cuentas institucionales. |
| Media | Reabrir un lote del historial | Guardar también la plantilla y los campos para regenerar certificados (hoy solo la lista: ver ADR-012). |
| Media | Borrar la cuenta desde la app | Hoy se pide por correo. |
| Media | Aviso de caracteres no soportados | Cuando un nombre usa glifos que la fuente elegida no tiene. |
| Baja | Proveedores de correo alternativos | Brevo o Resend detrás de la función de Vercel, si el cupo de Gmail no alcanza. |
| Baja | i18n, PWA, modo oscuro | Sin fecha. |
