# 08 · Seguridad y privacidad

La política pública para usuarios está en [`public/privacidad.html`](../public/privacidad.html) (`/privacidad.html`). Si cambia el manejo de datos, actualizar ambos documentos.

## Principio rector

**Los datos personales (nombres y correos) se procesan en el navegador.** Solo salen cuando el usuario lo ordena: al enviar un correo (función de Vercel → Gmail, o directo a su propio Gmail), al guardar en su propio Google Drive o, si inició sesión, al guardar el lote en su historial (Supabase, ADR-012). Los PDFs nunca se guardan en servidores de la app.

## Datos tratados

| Dato | Dónde vive | Se envía a |
|---|---|---|
| Plantilla y lista | Memoria, IndexedDB y `localStorage` del navegador | Nadie, salvo como PDF adjunto o a Drive |
| Historial (con sesión): lista original, nombre, correo y estado de cada persona | Supabase (Postgres + bucket privado `listas`, East US) | Solo el dueño (reglas RLS) |
| Sesión de la app | `localStorage` (supabase-js) | Supabase Auth |
| Configuración y registro de correos | `localStorage` | Nadie |
| Correo (destinatario, asunto, cuerpo, PDF) | — | Gmail de la app: `/api/send-email` → Gmail. Gmail propio: navegador → API de Gmail. Queda copia en "Enviados" de la cuenta remitente |
| Tokens de Google (Drive, Gmail) | Solo en memoria de la página | Solo a las API de Google |
| PDFs en Drive | Drive del organizador | Quien tenga el enlace (ver riesgos) |

## Medidas

1. **Secretos solo en el servidor**: `GMAIL_USER` y `GMAIL_APP_PASSWORD` viven en las variables de entorno de Vercel y en `.env.local` (ignorado por git). Nunca con prefijo `VITE_`, porque esas variables terminan en el código del navegador.
2. **`VITE_GOOGLE_CLIENT_ID` es público** por diseño (es un ID de cliente OAuth, no un secreto). No existe secreto de cliente en este flujo.
3. **Permisos mínimos de Google**: `drive.file` (la app ve únicamente lo que ella creó) y, solo si se elige enviar con la cuenta propia, `gmail.send` (enviar, no leer).
4. **Clave secreta de Supabase solo en el servidor** (`SUPABASE_SECRET_KEY`): la usa `/api/send-email` para verificar la sesión y llevar el cupo. El navegador usa la clave publicable; lo que puede leer o escribir lo deciden las reglas RLS de `supabase/migrations/`, no la clave.
5. **Sanitización**: las variables del correo se escapan como HTML. Nombres de archivo saneados.
6. **Validación de entradas**: formato real del archivo (no solo la extensión), 15 MB por archivo, 40 MB por plantilla, 8000 px y 25 MP por imagen.
7. **Dependencias**: revisar `npm audit` antes de cada versión.

## Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Terceros usando `/api/send-email` para mandar correos desde la cuenta Gmail de la app | Sin cabeceras CORS y con el `Origin` comprobado en el servidor (mismo host, `ALLOWED_ORIGINS` o localhost en desarrollo). Un solo destinatario por petición, asunto de una línea, mensaje ≤ 100 KB y adjunto solo PDF real ≤ 3 MB. Exige iniciar sesión (token de Supabase verificado en el servidor) y lleva un cupo diario por usuario en la base de datos (600 por defecto, `EMAIL_DAILY_LIMIT_PER_USER`; si Gmail rechaza el correo se devuelve el cupo). Además, límite por IP de 60 envíos/minuto y 600/día por instancia (`api/_lib/emailGuard.ts`, `EMAIL_DAILY_LIMIT_PER_IP`). Los errores de Gmail van a los logs, no al navegador. **Límite conocido:** un script puede falsificar el `Origin`, pero ahora necesita una cuenta y queda limitado por el cupo de esa cuenta. |
| Un usuario lee el historial de otro | Reglas RLS en `batches`, `batch_rows` y `storage.objects` (carpeta `<user_id>/…`); `email_usage` y las funciones de cupo solo para la clave secreta |
| Alguien con un enlace ve los certificados de otros | La carpeta de Drive es privada; cada PDF se comparte por separado («cualquiera con el enlace»), así un enlace o QR solo abre su propio PDF. Los IDs son aleatorios y no se pueden adivinar. |
| QR falsificado (PDF falso en otro Drive) | Aceptado: Uniautomate es una herramienta libre y el QR solo prueba que el PDF está en el Drive del organizador. La verificación formal corresponde a las plataformas a medida para instituciones, no a esta app. |
| Correos marcados como spam | Envío escalonado, contador de cupo, remitente reconocible |
| Destinatario equivocado | Revisión previa + envío de prueba |
| Cerrar la pestaña a mitad | Campaña y subida a Drive se reanudan sin duplicar |

## Privacidad y cumplimiento

- El organizador es el responsable del tratamiento de los datos de sus destinatarios.
- Revisar la normativa aplicable (por ejemplo, la Ley 29733 de protección de datos personales del Perú) y consultar con un asesor legal si se ofrece como servicio.
