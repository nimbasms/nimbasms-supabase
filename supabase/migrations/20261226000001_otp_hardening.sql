-- The former custom OTP example let anonymous browsers insert their own codes,
-- so anyone could validate any phone number. Close it where it was installed.
do $$
begin
  if to_regclass('public.otp_codes') is not null then
    drop policy if exists "otp_codes_insert_anon" on public.otp_codes;
    drop policy if exists "otp_codes_rate_limit" on public.otp_codes;
    alter table public.otp_codes enable row level security;
    revoke all on public.otp_codes from anon, authenticated;
  end if;
end;
$$;

-- `send-otp` is public and spends SMS credit: every request is counted here.
create table if not exists public.otp_requests (
  id              uuid primary key default gen_random_uuid(),
  phone           text not null,
  ip              text not null,
  verification_id text unique,
  created_at      timestamptz not null default now()
);

create index if not exists otp_requests_phone_idx
  on public.otp_requests (phone, created_at desc);
create index if not exists otp_requests_ip_idx
  on public.otp_requests (ip, created_at desc);
create index if not exists otp_requests_created_at_idx
  on public.otp_requests (created_at desc);

alter table public.otp_requests enable row level security;
revoke all on public.otp_requests from anon, authenticated;
grant all on public.otp_requests to service_role;

create or replace function public.register_otp_request(
  p_phone text,
  p_ip text,
  p_phone_limit integer,
  p_ip_limit integer,
  p_total_limit integer
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  since      timestamptz := now() - interval '1 hour';
  request_id uuid;
begin
  -- Serializes callers so that parallel requests cannot exceed the limits.
  perform pg_advisory_xact_lock(hashtext('nimba_otp_requests'));
  delete from public.otp_requests where created_at < now() - interval '1 day';

  if (select count(*) from public.otp_requests
      where phone = p_phone and created_at > since) >= p_phone_limit
    or (select count(*) from public.otp_requests
      where ip = p_ip and created_at > since) >= p_ip_limit
    or (select count(*) from public.otp_requests
      where created_at > since) >= p_total_limit
  then
    return null;
  end if;

  insert into public.otp_requests (phone, ip)
  values (p_phone, p_ip)
  returning id into request_id;
  return request_id;
end;
$$;

revoke all on function public.register_otp_request(text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.register_otp_request(text, text, integer, integer, integer)
  to service_role;
