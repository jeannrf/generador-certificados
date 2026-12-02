-- Cuentas e historial de Uniautomate (ADR-012).
-- Se pega en Supabase → SQL Editor → Run. Se puede volver a correr: todo usa "if not exists" / "or replace".
-- No se guardan PDFs: solo la lista original (Storage) y el resultado de cada fila (tabla batch_rows).

-- ---------------------------------------------------------------------------
-- Lotes: un registro por cada generación de certificados o envío de correos
-- ---------------------------------------------------------------------------
create table if not exists public.batches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind text not null check (kind in ('certificates', 'mail')),
  title text not null check (char_length(title) between 1 and 200),
  template_name text check (char_length(template_name) <= 200),
  -- Lista original tal como se subió (xlsx, csv o txt), en el bucket "listas"
  list_file_name text check (char_length(list_file_name) <= 200),
  list_file_path text check (char_length(list_file_path) <= 500),
  -- Carpeta de Google Drive del organizador (solo el ID y el nombre, nunca los archivos)
  drive_folder_id text check (char_length(drive_folder_id) <= 200),
  drive_folder_name text check (char_length(drive_folder_name) <= 300),
  drive_account text check (char_length(drive_account) <= 320),
  -- 'app' = Gmail de Uniautomate; si no, el correo de la cuenta de Google que envió
  email_sender text check (char_length(email_sender) <= 320),
  email_subject text check (char_length(email_subject) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists batches_user_created_idx on public.batches (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Filas: qué pasó con cada persona de la lista
-- ---------------------------------------------------------------------------
create table if not exists public.batch_rows (
  batch_id uuid not null references public.batches (id) on delete cascade,
  -- ID estable de la persona dentro del lote (Recipient.id)
  recipient_key text not null check (char_length(recipient_key) <= 100),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  row_number integer not null,
  name text check (char_length(name) <= 300),
  email text check (char_length(email) <= 320),
  -- generated: PDF creado · failed: error al crearlo · skipped: la fila tenía errores y no se generó
  -- not_applicable: lote de solo correos
  certificate_status text not null default 'not_applicable'
    check (certificate_status in ('generated', 'failed', 'skipped', 'not_applicable')),
  certificate_note text check (char_length(certificate_note) <= 500),
  drive_file_id text check (char_length(drive_file_id) <= 200),
  email_status text not null default 'not_sent'
    check (email_status in ('not_sent', 'sent', 'failed', 'unconfirmed')),
  email_note text check (char_length(email_note) <= 500),
  email_sent_at timestamptz,
  primary key (batch_id, recipient_key)
);

create index if not exists batch_rows_user_idx on public.batch_rows (user_id);

-- Mantener updated_at del lote al día cuando cambian sus filas o el propio lote
create or replace function public.touch_batch()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Una sola actualización por sentencia, aunque se guarden cientos de filas a la vez
create or replace function public.touch_batches_from_rows()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.batches set updated_at = now()
  where id in (select distinct batch_id from changed_rows);
  return null;
end;
$$;

drop trigger if exists batches_touch on public.batches;
create trigger batches_touch before update on public.batches
  for each row execute function public.touch_batch();

drop trigger if exists batch_rows_touch on public.batch_rows;
drop trigger if exists batch_rows_touch_insert on public.batch_rows;
create trigger batch_rows_touch_insert after insert on public.batch_rows
  referencing new table as changed_rows
  for each statement execute function public.touch_batches_from_rows();

drop trigger if exists batch_rows_touch_update on public.batch_rows;
create trigger batch_rows_touch_update after update on public.batch_rows
  referencing new table as changed_rows
  for each statement execute function public.touch_batches_from_rows();

-- Resumen por lote para la página de historial (respeta las reglas de acceso de quien consulta)
create or replace view public.batch_summaries
with (security_invoker = true)
as
select
  b.*,
  count(r.recipient_key)::int as total_rows,
  count(r.recipient_key) filter (where r.certificate_status = 'generated')::int as generated_count,
  count(r.recipient_key) filter (where r.certificate_status in ('failed', 'skipped'))::int as not_generated_count,
  count(r.recipient_key) filter (where r.email_status = 'sent')::int as emails_sent,
  count(r.recipient_key) filter (where r.email_status in ('failed', 'unconfirmed'))::int as emails_failed
from public.batches b
left join public.batch_rows r on r.batch_id = b.id
group by b.id;

-- ---------------------------------------------------------------------------
-- Reglas de acceso: cada usuario solo ve y cambia lo suyo
-- ---------------------------------------------------------------------------
alter table public.batches enable row level security;
alter table public.batch_rows enable row level security;

drop policy if exists "batches: dueño" on public.batches;
create policy "batches: dueño" on public.batches
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "batch_rows: dueño" on public.batch_rows;
create policy "batch_rows: dueño" on public.batch_rows
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check (
    (select auth.uid()) = user_id
    and exists (select 1 from public.batches b where b.id = batch_id and b.user_id = (select auth.uid()))
  );

-- Supabase ya no concede acceso a la API automáticamente: permisos explícitos
revoke all on public.batches, public.batch_rows, public.batch_summaries from anon;
grant select, insert, update, delete on public.batches, public.batch_rows to authenticated;
grant select on public.batch_summaries to authenticated;

-- ---------------------------------------------------------------------------
-- Cupo diario de correos enviados con el Gmail de Uniautomate (lo usa solo el servidor)
-- ---------------------------------------------------------------------------
create table if not exists public.email_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day date not null,
  sent integer not null default 0,
  primary key (user_id, day)
);

alter table public.email_usage enable row level security;
-- Sin políticas: ni anon ni authenticated pueden leerla ni escribirla
revoke all on public.email_usage from anon, authenticated;

-- Reserva un envío. Devuelve cuántos quedan hoy, o -1 si ya no hay cupo (no reserva nada).
-- El día se cuenta en hora de Lima.
create or replace function public.consume_email_quota(p_user uuid, p_limit integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_day date := (now() at time zone 'America/Lima')::date;
  v_sent integer;
begin
  insert into public.email_usage (user_id, day, sent)
  values (p_user, v_day, 1)
  on conflict (user_id, day) do update set sent = public.email_usage.sent + 1
  returning sent into v_sent;

  if v_sent > p_limit then
    update public.email_usage set sent = sent - 1 where user_id = p_user and day = v_day;
    return -1;
  end if;
  return p_limit - v_sent;
end;
$$;

-- Devuelve un envío reservado que Gmail no aceptó
create or replace function public.release_email_quota(p_user uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.email_usage
  set sent = greatest(sent - 1, 0)
  where user_id = p_user and day = (now() at time zone 'America/Lima')::date;
$$;

-- Cuántos envíos le quedan hoy (sin reservar nada), para mostrarlo antes de enviar
create or replace function public.email_quota_remaining(p_user uuid, p_limit integer)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(p_limit - coalesce((
    select sent from public.email_usage
    where user_id = p_user and day = (now() at time zone 'America/Lima')::date
  ), 0), 0);
$$;

revoke execute on function public.email_quota_remaining(uuid, integer) from public, anon, authenticated;
grant execute on function public.email_quota_remaining(uuid, integer) to service_role;
revoke execute on function public.consume_email_quota(uuid, integer) from public, anon, authenticated;
revoke execute on function public.release_email_quota(uuid) from public, anon, authenticated;
grant execute on function public.consume_email_quota(uuid, integer) to service_role;
grant execute on function public.release_email_quota(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Storage: bucket privado con la lista original de cada lote
-- Ruta: <user_id>/<batch_id>/<archivo>
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'listas',
  'listas',
  false,
  10485760,
  array[
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'text/csv',
    'text/plain',
    'application/octet-stream'
  ]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "listas: leer las propias" on storage.objects;
create policy "listas: leer las propias" on storage.objects
  for select to authenticated
  using (bucket_id = 'listas' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "listas: subir a la carpeta propia" on storage.objects;
create policy "listas: subir a la carpeta propia" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'listas' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "listas: borrar las propias" on storage.objects;
create policy "listas: borrar las propias" on storage.objects
  for delete to authenticated
  using (bucket_id = 'listas' and (storage.foldername(name))[1] = (select auth.uid())::text);
