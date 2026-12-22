-- Cupo diario de correos para quien envía sin cuenta (ADR-012, cambio del 2026-12-22).
-- La clave es un hash de la IP (nunca la IP en claro). Igual que email_usage: solo la clave secreta
-- del servidor puede usar estas funciones; anon y authenticated no ven ni tocan la tabla.

create table if not exists public.email_usage_anon (
  key text not null,
  day date not null,
  sent integer not null default 0,
  primary key (key, day)
);

alter table public.email_usage_anon enable row level security;
-- Sin políticas: ni anon ni authenticated pueden leerla ni escribirla
revoke all on public.email_usage_anon from anon, authenticated;

-- Reserva un envío. Devuelve cuántos quedan hoy, o -1 si ya no hay cupo (no reserva nada).
create or replace function public.consume_email_quota_anon(p_key text, p_limit integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_day date := (now() at time zone 'America/Lima')::date;
  v_sent integer;
begin
  insert into public.email_usage_anon (key, day, sent)
  values (p_key, v_day, 1)
  on conflict (key, day) do update set sent = public.email_usage_anon.sent + 1
  returning sent into v_sent;

  if v_sent > p_limit then
    update public.email_usage_anon set sent = sent - 1 where key = p_key and day = v_day;
    return -1;
  end if;
  return p_limit - v_sent;
end;
$$;

-- Devuelve un envío reservado que Gmail no aceptó
create or replace function public.release_email_quota_anon(p_key text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.email_usage_anon
  set sent = greatest(sent - 1, 0)
  where key = p_key and day = (now() at time zone 'America/Lima')::date;
$$;

-- Cuántos envíos le quedan hoy (sin reservar nada)
create or replace function public.email_quota_remaining_anon(p_key text, p_limit integer)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(p_limit - coalesce((
    select sent from public.email_usage_anon
    where key = p_key and day = (now() at time zone 'America/Lima')::date
  ), 0), 0);
$$;

revoke execute on function public.consume_email_quota_anon(text, integer) from public, anon, authenticated;
revoke execute on function public.release_email_quota_anon(text) from public, anon, authenticated;
revoke execute on function public.email_quota_remaining_anon(text, integer) from public, anon, authenticated;
grant execute on function public.consume_email_quota_anon(text, integer) to service_role;
grant execute on function public.release_email_quota_anon(text) to service_role;
grant execute on function public.email_quota_remaining_anon(text, integer) to service_role;
