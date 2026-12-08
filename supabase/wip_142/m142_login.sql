-- === login throttle (RPC-3, EDGE-1) ========================================
-- The two functions were never revoked: anyone could call
-- reserve_login_attempt six times to lock any email out of sign-in, or
-- reserve + resolve(…, true) to wipe the failures and guess forever. And
-- the lock was on the email alone, so six wrong passwords from anywhere
-- locked the real owner out too. Now the count is per email AND address:
--   - 6 failures for this email from this address in 15 minutes
--   - 30 failures from this address across all emails (password spraying)
--   - 60 failures for this email from anywhere (many addresses guessing)
-- so one stranger can't lock someone out, while guessing stays capped.
alter table public.login_attempts add column if not exists ip text;
create index if not exists login_attempts_ip_created_idx on public.login_attempts(ip, created_at);

create or replace function public.reserve_login_attempt(p_email text, p_ip text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  normalized_email text := lower(trim(p_email));
  address text := nullif(trim(coalesce(p_ip, '')), '');
  new_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext(normalized_email));

  if address is null then
    -- no address known: the old rule, on the email alone
    if (select count(*) from login_attempts
        where email = normalized_email and not succeeded
          and created_at > now() - interval '15 minutes') >= 6 then
      return null;
    end if;
  else
    if (select count(*) from login_attempts
        where email = normalized_email and ip = address and not succeeded
          and created_at > now() - interval '15 minutes') >= 6
       or (select count(*) from login_attempts
           where ip = address and not succeeded
             and created_at > now() - interval '15 minutes') >= 30
       or (select count(*) from login_attempts
           where email = normalized_email and not succeeded
             and created_at > now() - interval '15 minutes') >= 60 then
      return null;
    end if;
  end if;

  insert into login_attempts (email, succeeded, ip) values (normalized_email, false, address)
  returning id into new_id;
  return new_id;
end;
$$;

-- the old one-argument call (a login-with-throttle not redeployed yet)
create or replace function public.reserve_login_attempt(p_email text)
returns uuid
language sql
security definer
set search_path = public
as $$
  select public.reserve_login_attempt(p_email, null);
$$;

revoke all on function public.reserve_login_attempt(text, text) from public, anon, authenticated;
revoke all on function public.reserve_login_attempt(text) from public, anon, authenticated;
revoke all on function public.resolve_login_attempt(uuid, boolean) from public, anon, authenticated;
