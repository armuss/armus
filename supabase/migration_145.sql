-- migration_145.sql: the database half of the December 2026 security and
-- bug sweep. Run once in the Supabase SQL Editor, BEFORE deploying the edge
-- functions of the same change (they use the new columns and
-- cancel_booking_with_credit); safe to run again.

-- === 1. TIME ZONES ====================================================
-- profiles.timezone took any text. A made-up one ("Mars/Phobos") made every
-- email that shows a time in it fail - a student could switch off their
-- teacher's lesson reminder that way. An unknown zone now leaves the old
-- one in place (no error: the pages save it in the background). Browsers
-- still report some zones by an older or newer name than the database
-- knows; those are stored under the name it does know.
create or replace function public.armus_known_timezone(p_zone text)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  other text;
begin
  if p_zone is null or p_zone !~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$' then
    return null;
  end if;
  begin
    perform now() at time zone p_zone;
    return p_zone;
  exception when others then
    null;
  end;
  select case when a.old_name = p_zone then a.new_name else a.old_name end into other
  from (values
    ('Asia/Calcutta', 'Asia/Kolkata'), ('Asia/Katmandu', 'Asia/Kathmandu'),
    ('Asia/Rangoon', 'Asia/Yangon'), ('Asia/Saigon', 'Asia/Ho_Chi_Minh'),
    ('Asia/Istanbul', 'Europe/Istanbul'), ('Turkey', 'Europe/Istanbul'),
    ('Europe/Kiev', 'Europe/Kyiv'), ('Atlantic/Faeroe', 'Atlantic/Faroe'),
    ('America/Buenos_Aires', 'America/Argentina/Buenos_Aires'),
    ('America/Godthab', 'America/Nuuk'), ('Africa/Asmera', 'Africa/Asmara')
  ) as a(old_name, new_name)
  where p_zone in (a.old_name, a.new_name)
  limit 1;
  if other is null then
    return null;
  end if;
  begin
    perform now() at time zone other;
    return other;
  exception when others then
    return null;
  end;
end;
$$;

revoke all on function public.armus_known_timezone(text) from public, anon, authenticated;

-- every value a list of "HH:MM" strings - the shape both schedule editors
-- write. One bad value broke the "uygunluk" filter for every visitor.
create or replace function public.armus_slots_are_valid(p_value jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select case jsonb_typeof(p_value)
    when 'null' then true
    when 'array' then not exists (
      select 1 from jsonb_array_elements(p_value) s
      where jsonb_typeof(s) <> 'string' or (s #>> '{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    )
    else false
  end;
$$;

revoke all on function public.armus_slots_are_valid(jsonb) from public, anon, authenticated;
create or replace function public.profiles_guard_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  media_prefix text := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/teacher-uploads/' || new.id::text || '/';
  is_client boolean := coalesce(auth.role(), '') in ('anon', 'authenticated') and not public.is_admin();
begin
  if new.last_active_at is not null and new.last_active_at > now() then
    new.last_active_at := now();
  end if;

  -- migration_145.sql: an unknown zone keeps the old one
  if new.timezone is distinct from old.timezone then
    new.timezone := coalesce(public.armus_known_timezone(new.timezone), old.timezone);
  end if;

  if not is_client then
    return new;
  end if;

  if (new.photo_url is distinct from old.photo_url and new.photo_url is not null and left(new.photo_url, length(media_prefix)) <> media_prefix)
     or (new.video_url is distinct from old.video_url and new.video_url is not null and left(new.video_url, length(media_prefix)) <> media_prefix)
     or (new.certificate_file_url is distinct from old.certificate_file_url and new.certificate_file_url is not null and left(new.certificate_file_url, length(media_prefix)) <> media_prefix) then
    raise exception 'media_url_invalid: photos, videos and certificates must be uploaded to ARMUS';
  end if;

  if old.role = 'teacher' and old.status = 'approved' and new.name is distinct from old.name then
    raise exception 'name_locked: an approved teacher''s name changes through ARMUS support';
  end if;

  if new.languages is distinct from old.languages and new.languages is not null and jsonb_typeof(new.languages::jsonb) <> 'array' then
    raise exception 'languages_invalid: languages must be a list';
  end if;
  if new.weekly_availability is distinct from old.weekly_availability and new.weekly_availability is not null and jsonb_typeof(new.weekly_availability::jsonb) <> 'array' then
    raise exception 'availability_invalid: weekly availability must be a list';
  end if;
  -- migration_145.sql: and what's in the lists
  if new.weekly_availability is distinct from old.weekly_availability and new.weekly_availability is not null
     and exists (select 1 from jsonb_array_elements(new.weekly_availability::jsonb) d where not public.armus_slots_are_valid(d)) then
    raise exception 'availability_invalid: weekly availability must be lists of times';
  end if;
  if new.availability_dates is distinct from old.availability_dates and new.availability_dates is not null then
    if jsonb_typeof(new.availability_dates::jsonb) <> 'object' then
      raise exception 'availability_invalid: the schedule must be an object of days';
    end if;
    if exists (
      select 1 from jsonb_each(new.availability_dates::jsonb) d
      where d.key <> '_set' and not public.armus_slots_are_valid(d.value)
    ) then
      raise exception 'availability_invalid: every day must be a list of times';
    end if;
  end if;
  if new.pending_changes is distinct from old.pending_changes and new.pending_changes is not null then
    if jsonb_typeof(new.pending_changes::jsonb) <> 'object'
       or coalesce(jsonb_typeof(new.pending_changes::jsonb -> 'languages'), 'array') not in ('array', 'null')
       or coalesce(jsonb_typeof(new.pending_changes::jsonb -> 'weekly_availability'), 'array') not in ('array', 'null')
       or coalesce(jsonb_typeof(new.pending_changes::jsonb -> 'price'), 'number') not in ('number', 'null') then
      raise exception 'pending_changes_invalid: a pending change has the wrong shape';
    end if;
  end if;

  return new;
end;
$$;

-- the ones already stored
update public.profiles
set timezone = coalesce(public.armus_known_timezone(timezone), 'Europe/Istanbul')
where timezone is distinct from coalesce(public.armus_known_timezone(timezone), 'Europe/Istanbul');

-- === 2. SIGN-UP AND ACCOUNTS ==========================================
-- the name and city of a new account are free text from the sign-up call;
-- whatever comes in is cut to a sensible length (not refused: that would
-- block the sign-up itself)
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_provider text := coalesce(new.raw_app_meta_data->>'provider', 'email');
  v_social boolean := v_provider in ('google', 'apple');
begin
  insert into public.profiles (id, email, name, role, city, referral_code, email_verified)
  values (
    new.id,
    new.email,
    left(coalesce(nullif(new.raw_user_meta_data->>'name', ''), case when v_social then new.raw_user_meta_data->>'full_name' end, ''), 80),
    case when v_social then 'student' else coalesce(new.raw_user_meta_data->>'role', 'student') end,
    case when v_social then null else left(new.raw_user_meta_data->>'city', 80) end,
    upper(left(replace(new.id::text, '-', ''), 10)),
    v_social and new.email is not null and coalesce(new.raw_user_meta_data->>'email_verified', 'false') = 'true'
  );
  return new;
end;
$$;

-- Somebody can register with an email that isn't theirs and never confirm
-- it. When its real owner later taps Google or Apple in the app, Supabase
-- adds that sign-in to the same account - and the first person's password
-- and open sessions kept working on it. From now on, the moment Google or
-- Apple is added to an account whose email was never confirmed, the old
-- password stops working and every older session ends. (The real owner can
-- set a password again with "Şifremi unuttum".)
create or replace function public.guard_social_link()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(new.raw_app_meta_data->'providers', '[]'::jsonb) ?| array['google', 'apple']
     and not coalesce(old.raw_app_meta_data->'providers', '[]'::jsonb) ?| array['google', 'apple']
     and exists (select 1 from profiles where id = new.id and not coalesce(email_verified, false)) then
    new.encrypted_password := '';
    begin
      delete from auth.sessions where user_id = new.id;
    exception when others then
      -- never the reason a sign-in fails
      raise warning 'guard_social_link: could not end older sessions: %', sqlerrm;
    end;
  end if;
  return new;
end;
$$;

revoke all on function public.guard_social_link() from public, anon, authenticated;

drop trigger if exists guard_social_link on auth.users;
create trigger guard_social_link
  before update of raw_app_meta_data on auth.users
  for each row execute function public.guard_social_link();

-- === 3. PAYMENTS AND CREDITS ==========================================
-- the teacher's zone at the moment the student chose the time: read again
-- after the payment, a teacher who opened ARMUS abroad in those minutes
-- moved the lesson the student was paying for
alter table public.pending_payments add column if not exists teacher_timezone text;

-- payment and payout records outlive the account (the same as lessons,
-- migration_141.sql): with the account gone, a chargeback had nothing to
-- be matched to, and what a teacher was still owed was nowhere to be seen
alter table public.pending_payments drop constraint if exists pending_payments_student_id_fkey;
alter table public.withdrawal_requests drop constraint if exists withdrawal_requests_teacher_id_fkey;

-- a credit runs out at the end of its last day in Turkey, not at the minute
-- it was given: the pages and the reminder email only show the day
create or replace function public.set_lesson_credit_expiry()
returns trigger
language plpgsql
as $$
begin
  if new.expires_at is null and tg_op = 'INSERT' then
    new.expires_at := now() + interval '6 months';
  end if;
  if new.expires_at is not null then
    new.expires_at := (date_trunc('day', new.expires_at at time zone 'Europe/Istanbul') + interval '1 day' - interval '1 second') at time zone 'Europe/Istanbul';
  end if;
  return new;
end;
$$;

drop trigger if exists lesson_credits_set_expiry on public.lesson_credits;
create trigger lesson_credits_set_expiry
  before insert or update of expires_at on public.lesson_credits
  for each row execute function public.set_lesson_credit_expiry();

update public.lesson_credits set expires_at = expires_at where status in ('available', 'reserved');

-- the lesson's row is locked first: two refunds of one lesson at the same
-- moment gave two credits
create or replace function public.refund_booking_to_credit(p_booking_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  b record;
  p record;
  done boolean := false;
begin
  select id, student_id, teacher_id, teacher_name, price, duration_minutes into b from bookings where id = p_booking_id for update;
  if not found then
    return false;
  end if;

  select * into p from pending_payments
  where booking_id = b.id and status = 'succeeded'
  order by created_at desc
  limit 1;

  if p.id is not null and p.credit_id is not null then
    update lesson_credits
    set status = 'available', used_booking_id = null, used_at = null,
        value = coalesce(value, 0) + p.price,
        teacher_id = b.teacher_id, teacher_name = b.teacher_name,
        transferred_at = null,
        -- migration_142.sql: it now stands for this lesson, at its length
        duration_minutes = coalesce(b.duration_minutes, 50),
        -- migration_112.sql: at least 30 days left once it's back
        expires_at = greatest(coalesce(expires_at, now()), now() + interval '30 days')
    where id = p.credit_id and used_booking_id = b.id and status = 'used';
    done := found;
  elsif p.id is not null then
    if not exists (
      select 1 from lesson_credits
      where source_booking_id = b.id and student_id = b.student_id and source = 'refund'
    ) then
      insert into lesson_credits (student_id, teacher_id, teacher_name, source_booking_id, value, source, pending_payment_id, duration_minutes)
      values (b.student_id, b.teacher_id, b.teacher_name, b.id, p.price, 'refund', p.id, coalesce(b.duration_minutes, 50));
      done := true;
    end if;
  else
    update lesson_credits
    set status = 'available', used_booking_id = null, used_at = null,
        expires_at = greatest(coalesce(expires_at, now()), now() + interval '30 days')
    where used_booking_id = b.id and status = 'used';
    done := found;
  end if;

  if done then
    update bookings set refunded = true where id = b.id;
  end if;

  return done;
end;
$$;

revoke all on function public.refund_booking_to_credit(uuid) from public, anon, authenticated;

-- cancelling a lesson and giving its credit back in one step (cancel-booking).
-- They were two calls: a lost connection between them left the lesson
-- cancelled and the credit gone. The teacher's monthly limit still answers
-- AR003, and then nothing is changed.
create or replace function public.cancel_booking_with_credit(
  p_booking_id uuid,
  p_cancelled_by text,
  p_late_cancel boolean,
  p_counts_as_teacher_cancel boolean,
  p_cancel_weight integer,
  p_give_credit boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  given boolean := false;
begin
  update bookings
  set status = 'cancelled',
      cancelled_at = now(),
      cancelled_by = p_cancelled_by,
      late_cancel = p_late_cancel,
      counts_as_teacher_cancel = p_counts_as_teacher_cancel,
      cancel_weight = p_cancel_weight
  where id = p_booking_id and status = 'confirmed';
  if not found then
    return jsonb_build_object('cancelled', false, 'refunded', false);
  end if;
  if p_give_credit then
    given := public.refund_booking_to_credit(p_booking_id);
  end if;
  return jsonb_build_object('cancelled', true, 'refunded', given);
end;
$$;

revoke all on function public.cancel_booking_with_credit(uuid, text, boolean, boolean, integer, boolean) from public, anon, authenticated;
grant execute on function public.cancel_booking_with_credit(uuid, text, boolean, boolean, integer, boolean) to service_role;

-- a teacher whose account is gone, like one whose account is closed: a
-- student still on the card page gets a lesson credit instead of a lesson
-- with nobody. (The demo teachers' ids aren't uuids.)
create or replace function public.enforce_teacher_not_banned()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from profiles p
    where p.id::text = new.teacher_id and coalesce(p.is_banned, false)
  ) then
    raise exception using errcode = 'AR002', message = 'teacher_banned: bu ogretmenin hesabi kapatildi';
  end if;
  if new.teacher_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     and not exists (select 1 from profiles p where p.id::text = new.teacher_id) then
    raise exception using errcode = 'AR002', message = 'teacher_gone: bu ogretmenin hesabi yok';
  end if;
  return new;
end;
$$;

-- payments that charged the card but ended without a lesson can be found
-- and disputed like the others; one stuck halfway shows up after an hour
create or replace function public.admin_find_payments(p_query text)
returns TABLE(id uuid, type text, status text, price numeric, refunded_amount numeric, created_at timestamp with time zone, student_id uuid, student_name text, student_email text, teacher_id text, teacher_name text, booking_id uuid, lesson_date date, lesson_time text, iyzico_payment_id text, card_fingerprint text, chargeback_at timestamp with time zone, chargeback_note text, chargeback_outcome text)
language plpgsql
stable security definer
set search_path = public
as $$
declare
  q text := lower(trim(coalesce(p_query, '')));
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  return query
  select p.id, p.type, p.status, p.price, coalesce(p.refunded_amount, 0), p.created_at,
         p.student_id, coalesce(s.name, p.student_name), s.email, p.teacher_id, p.teacher_name,
         b.id, b.lesson_date, b.lesson_time, p.iyzico_payment_id, p.card_fingerprint,
         p.chargeback_at, p.chargeback_note, p.chargeback_outcome
  from pending_payments p
  left join profiles s on s.id = p.student_id
  left join bookings b on b.id = p.booking_id
  where (p.status in ('succeeded', 'slot_taken', 'time_passed', 'paid_no_booking')
         or (p.status = 'processing' and p.created_at < now() - interval '1 hour'))
    and (
      q = ''
      or lower(coalesce(s.email, '')) like '%' || q || '%'
      or lower(coalesce(s.name, '')) like '%' || q || '%'
      or lower(coalesce(p.iyzico_payment_id, '')) = q
      or p.id::text = q
      or p.chargeback_at is not null and q = 'chargeback'
    )
  order by p.chargeback_at desc nulls last, p.created_at desc
  limit 50;
end;
$$;

create or replace function public.bookings_paid_by(p_payment_id uuid)
returns SETOF uuid
language sql
stable security definer
set search_path = public
as $$
  select booking_id from pending_payments where id = p_payment_id and booking_id is not null
  union
  select used_booking_id from lesson_credits where pending_payment_id = p_payment_id and used_booking_id is not null
  union
  -- migration_145.sql: a card top-up on a credit that came back and then
  -- paid for another lesson
  select c.used_booking_id
  from pending_payments p
  join lesson_credits c on c.id = p.credit_id
  where p.id = p_payment_id and c.used_booking_id is not null;
$$;

create or replace function public.admin_record_chargeback(p_payment_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  p record;
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  update pending_payments
  set chargeback_at = coalesce(chargeback_at, now()), chargeback_note = p_note, chargeback_outcome = null
  where id = p_payment_id and status in ('succeeded', 'slot_taken', 'time_passed', 'paid_no_booking')
  returning * into p;
  if not found then
    raise exception 'payment not found';
  end if;

  update bookings set payout_hold = true
  where id in (select public.bookings_paid_by(p.id));

  update profiles
  set account_locked = true, account_locked_reason = 'chargeback', account_locked_at = now()
  where id = p.student_id;
end;
$$;

create or replace function public.admin_resolve_chargeback(p_payment_id uuid, p_outcome text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  p record;
  was_lost boolean;
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;
  if p_outcome not in ('won', 'lost') then
    raise exception 'outcome must be won or lost';
  end if;

  select chargeback_outcome is not distinct from 'lost' into was_lost
  from pending_payments where id = p_payment_id;

  update pending_payments
  set chargeback_outcome = p_outcome
  where id = p_payment_id and chargeback_at is not null
  returning * into p;
  if not found then
    raise exception 'no chargeback on this payment';
  end if;

  if p_outcome = 'won' then
    update bookings set payout_hold = false
    where id in (select public.bookings_paid_by(p.id));

    -- migration_145.sql: a "lost" pressed by mistake gives the credits back
    if was_lost and not exists (select 1 from profiles where id = p.student_id and coalesce(is_banned, false)) then
      update lesson_credits set status = 'available'
      where status = 'forfeited' and (pending_payment_id = p.id or id = p.credit_id);
    end if;

    -- another one still open, or lost, keeps the account locked
    if not exists (
      select 1 from pending_payments
      where student_id = p.student_id and chargeback_at is not null
        and id <> p.id and coalesce(chargeback_outcome, 'open') <> 'won'
    ) then
      update profiles
      set account_locked = false, account_locked_reason = null, account_locked_at = null
      where id = p.student_id and account_locked_reason = 'chargeback';
    end if;
  else
    update lesson_credits set status = 'forfeited'
    where pending_payment_id = p.id and status in ('available', 'reserved');

    -- migration_145.sql: the reward somebody else got for this lesson, and
    -- a credit this payment had topped up
    update lesson_credits set status = 'forfeited'
    where source = 'referral' and status in ('available', 'reserved')
      and source_booking_id in (select public.bookings_paid_by(p.id));
    update lesson_credits set status = 'forfeited'
    where id = p.credit_id and status in ('available', 'reserved');
  end if;
end;
$$;

-- checkouts left in 'processing' (the function was stopped halfway) are
-- finished by the same run (payment-callback's finishInterrupted)
select cron.schedule(
  'armus-reconcile-payments',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/payment-callback',
    headers := public.armus_trigger_headers(),
    body := '{"action": "reconcile"}'::jsonb
  )
  where exists (
    select 1 from pending_payments
    where status in ('pending', 'failed', 'processing')
      and last_reconciled_at is null
      and created_at < now() - interval '35 minutes'
      and created_at > now() - interval '48 hours'
  )
  $$
);

-- the reward is for a lesson that "gerçekten yapıldı" (sss.html): both
-- sides have to have been in the lesson room
create or replace function public.reward_due_referrals()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  paid integer := 0;
begin
  for r in
    select distinct on (ref.id) ref.id as referral_id, ref.referrer_id,
           b.id as booking_id, b.teacher_id, b.teacher_name, b.price
    from referrals ref
    join bookings b on b.student_id = ref.referred_id
    join pending_payments p on p.booking_id = b.id
    where ref.status = 'pending'
      and b.type = 'lesson'
      and b.status = 'confirmed'
      and not coalesce(b.refunded, false)
      and not coalesce(b.teacher_no_show, false)
      and not coalesce(b.technical_issue, false)
      and not coalesce(b.payout_hold, false)
      and p.status = 'succeeded'
      and p.credit_id is null
      and p.chargeback_at is null
      and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
          + make_interval(mins => b.duration_minutes) + interval '24 hours' < now()
      and (select count(distinct lp.role) from lesson_presence lp where lp.booking_id = b.id) = 2
      and not exists (
        select 1 from attendance_reports ar
        where ar.booking_id = b.id and ar.status in ('open', 'explained', 'upheld')
      )
    order by ref.id, b.lesson_date, b.lesson_time
  loop
    update referrals
    set status = 'rewarded', rewarded_at = now(), rewarded_booking_id = r.booking_id
    where id = r.referral_id and status = 'pending';
    if found then
      -- the referrer never booked this teacher: their credit shows the
      -- short name ("Ahmet Y."), as everywhere else for someone who isn't
      -- the teacher's student yet
      insert into lesson_credits (student_id, teacher_id, teacher_name, source_booking_id, value, source)
      values (r.referrer_id, r.teacher_id, public.short_display_name(r.teacher_name), r.booking_id, r.price, 'referral');
      paid := paid + 1;
    end if;
  end loop;
  return paid;
end;
$$;

-- --- payout requests ---
-- one open request at a time, a real amount, a Turkish IBAN. The balance
-- check lives in the pages only, so two tabs could ask for the same money.
create or replace function public.check_withdrawal_request()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  is_client boolean := coalesce(auth.role(), '') in ('anon', 'authenticated');
begin
  if not is_client then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.amount = 'NaN'::numeric or new.amount < 1 or new.amount <> round(new.amount, 2) then
      raise exception 'withdrawal_amount_invalid: not a valid amount';
    end if;
    new.iban := upper(regexp_replace(new.iban, '\s', '', 'g'));
    if new.iban !~ '^TR[0-9]{24}$' then
      raise exception 'withdrawal_iban_invalid: not a Turkish IBAN';
    end if;
    new.iban_name := left(trim(new.iban_name), 120);
    new.note := left(new.note, 1000);
    perform pg_advisory_xact_lock(hashtext('withdrawal:' || new.teacher_id::text));
    if exists (select 1 from withdrawal_requests where teacher_id = new.teacher_id and status = 'pending') then
      raise exception 'withdrawal_pending_exists: there is already an open request';
    end if;
    return new;
  end if;

  -- an admin decides a request; what was asked for, and where to, stays as
  -- the teacher wrote it. Only the owner can change a decided one.
  new.teacher_id := old.teacher_id;
  new.amount := old.amount;
  new.iban := old.iban;
  new.iban_name := old.iban_name;
  new.note := old.note;
  new.requested_at := old.requested_at;
  if new.status is distinct from old.status and old.status <> 'pending' and not public.is_owner() then
    raise exception 'withdrawal_decided: this request has already been processed';
  end if;
  return new;
end;
$$;

revoke all on function public.check_withdrawal_request() from public, anon, authenticated;

drop trigger if exists withdrawal_requests_check on public.withdrawal_requests;
create trigger withdrawal_requests_check
  before insert or update on public.withdrawal_requests
  for each row execute function public.check_withdrawal_request();

-- === 4. DELETED ACCOUNTS ==============================================
-- a trial that had already become the teacher's (the student bought a
-- package or took a lesson after it) stays theirs: the proof is in the
-- credits, and those go with the student
alter table public.bookings add column if not exists trial_converted boolean not null default false;
create or replace function public.close_deleted_student_lessons(p_student_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- migration_145.sql: the student's earliest trial with each teacher that
  -- turned into a package or a lesson (bookings.js armusTrialCountsAsEarned)
  update bookings b
  set trial_converted = true
  where b.student_id = p_student_id
    and b.type = 'trial'
    and b.status <> 'cancelled'
    and not exists (
      select 1 from bookings e
      where e.student_id = b.student_id and e.teacher_id = b.teacher_id and e.type = 'trial'
        and e.status <> 'cancelled' and e.id <> b.id
        and (e.created_at, e.id) < (b.created_at, b.id)
    )
    and (
      exists (
        select 1 from bookings l
        where l.student_id = b.student_id and l.teacher_id = b.teacher_id and l.type = 'lesson' and l.status <> 'cancelled'
      )
      or exists (
        select 1 from lesson_credits c
        where c.student_id = b.student_id and c.teacher_id = b.teacher_id and c.source = 'package' and c.status <> 'refunded'
      )
    );

  -- under 12 hours to go, or running now: a late cancellation
  update bookings
  set status = 'cancelled', cancelled_at = now(), cancelled_by = 'student', late_cancel = true, refunded = false
  where student_id = p_student_id
    and status = 'confirmed'
    and ((lesson_date + lesson_time::time) at time zone teacher_timezone) <= now() + interval '12 hours'
    and ((lesson_date + lesson_time::time) at time zone teacher_timezone) + make_interval(mins => duration_minutes) > now();

  -- 12 hours or more to go: cancelled, the slot is free again
  update bookings
  set status = 'cancelled', cancelled_at = now(), cancelled_by = 'student', refunded = false
  where student_id = p_student_id
    and status = 'confirmed'
    and ((lesson_date + lesson_time::time) at time zone teacher_timezone) > now() + interval '12 hours';

  -- the name is the only thing about the student on a lesson
  update bookings
  set student_name = 'Silinmiş hesap'
  where student_id = p_student_id;
  -- and on a payment, which now stays too (migration_145.sql)
  update pending_payments
  set student_name = 'Silinmiş hesap'
  where student_id = p_student_id;
end;
$$;

revoke all on function public.close_deleted_student_lessons(uuid) from public, anon, authenticated;

-- deleting an account isn't unblocking somebody: the cascade removed the
-- block, and the lessons it had cancelled then counted against the teacher
create or replace function public.count_block_cancellations_on_unblock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from profiles where id = old.student_id)
     or not exists (select 1 from profiles where id = old.teacher_id) then
    return old;
  end if;
  if old.blocked_at < now() - interval '30 days' then
    return old;
  end if;

  perform set_config('armus.cancel_recount', 'on', true);

  update bookings
  set counts_as_teacher_cancel = true
  where teacher_id = old.teacher_id::text
    and student_id = old.student_id
    and status = 'cancelled'
    and cancelled_by = 'teacher'
    and not counts_as_teacher_cancel
    and cancelled_at >= old.blocked_at - interval '5 minutes';

  perform set_config('armus.cancel_recount', 'off', true);
  return old;
end;
$$;

-- === 5. ATTENDANCE REPORTS ============================================
-- a no-show report hides the teacher from new students until it's decided;
-- when the student's account was deleted the report went with it and the
-- hide stayed, with nothing left to decide
create or replace function public.unhide_after_report_deleted()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.type = 'no_show' and old.status in ('open', 'explained')
     and not exists (
       select 1 from attendance_reports
       where teacher_id = old.teacher_id and type = 'no_show' and status in ('open', 'explained') and id <> old.id
     ) then
    perform set_config('armus.attendance_system_update', 'on', true);
    update profiles
    set hidden_from_new_students = (penalty_hide_reason is not null),
        hidden_reason = penalty_hide_reason,
        hidden_at = case when penalty_hide_reason is null then null else hidden_at end
    where id::text = old.teacher_id;
    perform set_config('armus.attendance_system_update', 'off', true);
  end if;
  return old;
end;
$$;

revoke all on function public.unhide_after_report_deleted() from public, anon, authenticated;

drop trigger if exists attendance_reports_after_delete on public.attendance_reports;
create trigger attendance_reports_after_delete
  after delete on public.attendance_reports
  for each row execute function public.unhide_after_report_deleted();

-- the teacher's explanation can't move the report to another date either
-- (the 30-day and monthly counts go by created_at)
create or replace function public.enforce_attendance_report_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- migration_122.sql: the resolving admin's profile was deleted
  -- (resolved_by "on delete set null", below) - this null used to be
  -- refused like a teacher's write, so that admin couldn't delete their
  -- account
  if new.resolved_by is null and old.resolved_by is not null
     and (to_jsonb(new) - 'resolved_by') = (to_jsonb(old) - 'resolved_by') then
    return new;
  end if;

  if public.is_admin() then
    -- migration_122.sql: a decided report keeps its outcome and who
    -- decided it - a second admin's stale page could flip upheld to
    -- dismissed (unhiding the teacher, a false-report strike)
    if old.status in ('upheld', 'dismissed') then
      if new.status is distinct from old.status or new.false_report is distinct from old.false_report then
        raise exception 'attendance_report_decided: this report has already been resolved';
      end if;
      new.resolved_by := old.resolved_by;
      new.resolved_at := old.resolved_at;
      return new;
    end if;
    new.resolved_by := auth.uid();
    if new.status is distinct from old.status and new.status in ('upheld', 'dismissed') then
      new.resolved_at := now();
    end if;
    return new;
  end if;

  -- everything below is the reported teacher explaining themselves
  if old.status <> 'open' then
    raise exception 'attendance_report_locked: this report has already been reviewed';
  end if;

  if new.status is distinct from 'explained' then
    raise exception 'attendance_report_locked: only an admin can set the final outcome';
  end if;

  -- migration_122.sql: tech_side/minutes_held (whether an upheld
  -- technical report refunds the student) and false_report (a student's
  -- strikes) were left writable by the reported teacher
  if new.booking_id is distinct from old.booking_id
    or new.teacher_id is distinct from old.teacher_id
    or new.student_id is distinct from old.student_id
    or new.type is distinct from old.type
    or new.late_minutes is distinct from old.late_minutes
    or new.student_note is distinct from old.student_note
    or new.tech_side is distinct from old.tech_side
    or new.minutes_held is distinct from old.minutes_held
    or new.false_report is distinct from old.false_report
  then
    raise exception 'attendance_report_locked: cannot modify the original report';
  end if;

  -- the comment above promises "nothing else" changes besides
  -- teacher_explanation/status - resolved_at/resolved_by weren't
  -- actually held to that: a non-admin update reaching this point could
  -- still set them to anything (a fabricated past timestamp, someone
  -- else's profile id posing as the resolving admin) since only the
  -- columns explicitly listed above were locked (migration_43.sql).
  new.resolved_at := old.resolved_at;
  new.resolved_by := old.resolved_by;
  new.id := old.id;
  new.created_at := old.created_at;
  new.explained_at := now();
  return new;
end;
$$;

-- "a pattern of late starts" needs at least 3 of them: 5% of a month with
-- fewer than 20 lessons is less than one, so a single confirmed 2-minute
-- delay hid a teacher from everyone for 30 days
create or replace function public.handle_attendance_report_resolution()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  total_no_shows integer;
  recent_no_shows integer;
  report_teacher_tz text;
  month_start_local timestamptz;
  month_end_local timestamptz;
  month_lesson_count integer;
  month_late_count integer;
  booking_type text;
  new_trial_count integer;
  new_tier integer;
  unhide_at timestamptz;
  requires_ack boolean;
  false_count integer;
begin
  if new.status is not distinct from old.status then
    return new;
  end if;

  -- migration_142.sql: only an admin's decision acts on profiles - the
  -- reported teacher's own "explained" update never turns the bypass on
  if new.status not in ('dismissed', 'upheld') then
    return new;
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  if new.status = 'dismissed' then

    -- migration_112.sql: a made-up report - warn the student twice, close
    -- their account on the third
    if new.false_report then
      select count(*) into false_count
      from attendance_reports
      where student_id = new.student_id and false_report;

      if false_count >= 3 then
        update profiles set is_banned = true, banned_at = now()
        where id = new.student_id and coalesce(is_banned, false) = false;
      end if;

      perform public.notify_policy(jsonb_build_object('type', 'false_report', 'report_id', new.id, 'count', false_count));
    end if;

    -- another no-show report still waiting for review keeps the hide in
    -- place (only those hide - migration_112.sql)
    if exists (
      select 1 from attendance_reports
      where teacher_id = new.teacher_id and status in ('open', 'explained') and id <> new.id
        and type = 'no_show'
    ) then
      perform set_config('armus.attendance_system_update', 'off', true);
      return new;
    end if;

    -- migration_104.sql: nothing else pending - back to whatever penalty
    -- is actually in force (penalty_hide_reason), independent of this
    -- false alarm. This used to refuse to unhide anyone with an upheld
    -- report ANYWHERE in their history, including one long since served
    -- (a tier-1 trial hide is cleared the same day) or already lifted by
    -- an admin - so for any teacher with a past upheld report, a later
    -- false alarm, once dismissed, left them hidden from new students
    -- indefinitely. An active hidden_until (the hidden-from-everyone
    -- escalation) is its own column with its own expiry and is left
    -- alone; every path that sets it also sets a penalty, so the old
    -- "coalesce(hidden_until, now()) <= now()" guard here is no longer
    -- needed (and it's what stranded a teacher whose false alarm was
    -- dismissed DURING an escalation - nothing ever came back to unhide
    -- them after it expired).
    update profiles
    set hidden_from_new_students = (penalty_hide_reason is not null),
        hidden_reason = penalty_hide_reason,
        hidden_at = case when penalty_hide_reason is null then null else hidden_at end
    where id::text = new.teacher_id;
    perform set_config('armus.attendance_system_update', 'off', true);
    return new;
  end if;

  if new.status = 'upheld' then

    if new.type = 'no_show' then

      -- migration_106.sql: the lesson never happened - back to the
      -- student, out of the teacher's pay (it used to stay "confirmed"
      -- and count as a completed, paid lesson)
      if public.refund_teacher_no_show_lesson(new.booking_id) then
        perform public.notify_teacher_no_show_refunds(array[new.booking_id]);
      end if;

      select count(*) into total_no_shows
      from attendance_reports
      where teacher_id = new.teacher_id and type = 'no_show' and status = 'upheld';

      if total_no_shows >= 10 then
        update profiles set is_banned = true, banned_at = now() where id::text = new.teacher_id;
      else
        select count(*) into recent_no_shows
        from attendance_reports
        where teacher_id = new.teacher_id and type = 'no_show' and status = 'upheld'
          and created_at >= now() - interval '30 days';

        if recent_no_shows >= 3 then
          update profiles
          set hidden_until = greatest(coalesce(hidden_until, now()), now() + interval '14 days')
          where id::text = new.teacher_id;

          -- migration_112.sql: and the admin is told to consider a ban
          -- (once per 30 days)
          update profiles
          set ban_suggested_at = now()
          where id::text = new.teacher_id
            and coalesce(is_banned, false) = false
            and (ban_suggested_at is null or ban_suggested_at < now() - interval '30 days');
          if found then
            perform public.notify_policy(jsonb_build_object('type', 'ban_suggestion', 'teacher_id', new.teacher_id, 'count', recent_no_shows));
          end if;
        end if;
      end if;

      -- migration_100.sql: a SEPARATE, finer-grained ladder for a missed
      -- TRIAL specifically (a new student's first impression) - counts
      -- LIFETIME upheld trial no-shows and escalates per occurrence,
      -- independent of (and in addition to) the flat thresholds just
      -- above. Only ever hides from NEW students (hidden_from_new_students),
      -- never the harsher hidden-from-everyone tier, and is only ever
      -- cleared by the teacher's own action (self_unhide_from_new_students
      -- below) once eligible - never automatically.
      select b.type into booking_type from bookings b where b.id = new.booking_id;

      if booking_type = 'trial' then
        update profiles
        set trial_noshow_count = trial_noshow_count + 1
        where id::text = new.teacher_id
        returning trial_noshow_count into new_trial_count;

        if new_trial_count is not null then
          new_tier := least(new_trial_count, 5);

          unhide_at := case new_tier
            when 1 then now()
            when 2 then now() + interval '7 days'
            when 3 then now() + interval '14 days'
            when 4 then now() + interval '30 days'
            else now() + interval '730 days'
          end;
          requires_ack := new_tier <= 2;

          -- migration_104.sql: records the penalty, but never downgrades
          -- an admin-only regular penalty already in force into this
          -- self-service one
          update profiles
          set hidden_from_new_students = true,
              penalty_hide_reason = case when penalty_hide_reason in ('no_show', 'late') then penalty_hide_reason else 'trial_no_show' end,
              hidden_reason = case when penalty_hide_reason in ('no_show', 'late') then penalty_hide_reason else 'trial_no_show' end,
              hidden_at = now(),
              trial_hidden_tier = new_tier,
              trial_unhide_eligible_at = unhide_at,
              trial_unhide_requires_ack = requires_ack
          where id::text = new.teacher_id
            and coalesce(is_banned, false) = false;
        end if;
      else
        -- migration_104.sql: a regular (non-trial) upheld no-show keeps
        -- the teacher hidden from new students until an admin clears it
        -- - the existing behavior, now recorded as a penalty instead of
        -- only implied by the report having been pending
        update profiles
        set hidden_from_new_students = true,
            penalty_hide_reason = 'no_show',
            hidden_reason = 'no_show'
        where id::text = new.teacher_id;
      end if;

    elsif new.type = 'late' then

      -- migration_112.sql: a confirmed late start is a warning - no hide.
      -- Only a pattern (over 5% of a month's lessons) still hides the
      -- teacher from everyone for 30 days.
      select b.teacher_timezone into report_teacher_tz
      from bookings b where b.id = new.booking_id;
      report_teacher_tz := coalesce(report_teacher_tz, 'Europe/Istanbul');

      month_start_local := date_trunc('month', new.created_at at time zone report_teacher_tz) at time zone report_teacher_tz;
      month_end_local := month_start_local + interval '1 month';

      select count(*) into month_lesson_count
      from bookings b
      where b.teacher_id = new.teacher_id
        and b.status <> 'cancelled'
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) >= month_start_local
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) < month_end_local
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) <= now();

      select count(*) into month_late_count
      from attendance_reports
      where teacher_id = new.teacher_id and type = 'late' and status = 'upheld'
        and created_at >= month_start_local and created_at < month_end_local;

      if month_lesson_count > 0 and month_late_count >= 3 and (month_late_count::numeric / month_lesson_count) > 0.05 then
        update profiles
        set hidden_until = greatest(coalesce(hidden_until, now()), now() + interval '30 days')
        where id::text = new.teacher_id;
      end if;

    elsif new.type = 'technical' then

      -- migration_112.sql: the teacher's side, under half the lesson held -
      -- the lesson goes back to the student, no penalty. migration_140.sql:
      -- half of the lesson's own length (under 25 of 50 minutes, under 13
      -- of a 25-minute trial)
      if new.tech_side = 'teacher'
         and coalesce(new.minutes_held, 0) * 2 < coalesce((select b.duration_minutes from bookings b where b.id = new.booking_id), 50) then
        if public.refund_technical_issue_lesson(new.booking_id) then
          perform public.notify_policy(jsonb_build_object('type', 'technical_refund', 'booking_id', new.booking_id));
        end if;
      end if;

    end if;

  end if;

  perform set_config('armus.attendance_system_update', 'off', true);

  return new;
end;
$$;

-- === 6. REVIEWS =======================================================
-- the class page asks for the stars when somebody leaves, often a minute or
-- two before the scheduled end - and those reviews were refused without a
-- word. The last 10 minutes count as the end.
do $$
declare
  rule text;
begin
  select with_check into rule from pg_policies
  where schemaname = 'public' and tablename = 'reviews' and policyname = 'reviews_insert_own_student';
  if rule is null then
    raise exception 'reviews_insert_own_student not found';
  end if;
end;
$$;

drop policy if exists "reviews_insert_own_student" on public.reviews;
create policy "reviews_insert_own_student"
  on public.reviews for insert
  with check (
    auth.uid() = student_id
    and student_name = (select p.name from public.profiles p where p.id = auth.uid())
    and not exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and (coalesce(p.is_banned, false) or coalesce(p.account_locked, false))
    )
    and exists (
      select 1 from public.bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.teacher_id = reviews.teacher_id
        and b.status = 'confirmed'
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes::integer - 10) <= now()
        and not exists (
          select 1 from public.attendance_reports r
          where r.booking_id = b.id and r.type = 'no_show' and r.status <> 'dismissed'
        )
    )
  );

-- === 7. MESSAGES ======================================================
-- What counts as a phone number, an address or an outside app. It missed
-- Turkish endings ("whatsapptan yaz"), other signs between the digits
-- (0532_111_22_33) and links (t.me/ali), and refused ordinary messages:
-- clock times, years and scores in a row looked like a phone number.
-- Word for word the same rule in messages.js and mobile/lib/messages.ts
-- (which is why there is no lookbehind here: older phones don't have it).
create or replace function public.armus_has_contact_info(p_text text)
returns boolean
language plpgsql
immutable
as $$
declare
  t text := coalesce(p_text, '');
  n text;
begin
  if t = '' then
    return false;
  end if;
  -- invisible characters and the emoji keycap out, other scripts' digits and
  -- Turkish i's folded, a URL's encoded spaces and pluses back
  t := regexp_replace(t, '[\u200B-\u200F\u2060\uFEFF\u00AD\uFE0F\u20E3]', '', 'g');
  t := translate(t, '０１２３４５６７８９＠٠١٢٣٤٥٦٧٨٩', '0123456789@0123456789');
  t := translate(t, 'İIı', 'iii');
  t := replace(replace(replace(t, '%20', ' '), '%2B', '+'), '%40', '@');
  t := lower(t);
  -- full dates (15.12.2026, 2026-12-15) aren't phone numbers
  t := regexp_replace(t, '(^|[^0-9])[0-9]{1,2}[./-][0-9]{1,2}[./-](19|20)[0-9]{2}(?![0-9])', '\1 ; ', 'g');
  t := regexp_replace(t, '(^|[^0-9])(19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2}(?![0-9])', '\1 ; ', 'g');

  -- an email address, written out or spelled ("ali at gmail dot com")
  if t ~ '[a-z0-9._%+-]+\s*(@|\(at\)|\[at\])\s*[a-z0-9.-]+\s*(\.|\(dot\)|\[dot\])\s*[a-z]{2,}'
     or t ~ '\m(gmail|hotmail|outlook|yahoo|yandex|icloud)\s*(\.|dot|nokta)\s*(com|net)\M'
     or t ~ '\mgmail(''?(den|im|imden|e|de))\M' then
    return true;
  end if;

  -- a Turkish mobile number: any signs (not letters) between the groups, and
  -- not starting in the middle of another number
  if t ~ '(^|[^0-9])(\+?\s*9\s*0)?[^0-9a-z]{0,4}0?[^0-9a-z]{0,4}5[0-9]{2}[^0-9a-z]{0,4}[0-9]{3}[^0-9a-z]{0,4}[0-9]{2}[^0-9a-z]{0,4}[0-9]{2}(?![0-9])' then
    return true;
  end if;

  -- any other run of 10+ digits, once clock times, years and lists
  -- ("65, 70, 75") are out of it
  n := regexp_replace(t, '(^|[^0-9])([01]?[0-9]|2[0-3])[.:][0-5][0-9](?![0-9])', '\1 ; ', 'g');
  n := regexp_replace(n, '(^|[^0-9])(19|20)[0-9]{2}(?![0-9])', '\1 ; ', 'g');
  n := regexp_replace(n, ',\s+', ' ; ', 'g');
  if n ~ '([0-9][^0-9a-z;]{0,3}){9,}[0-9]' then
    return true;
  end if;

  -- outside apps and their links; "numaram/numaramı" and "telefonum" (my
  -- number / my phone), not "sayfa numarası" (ı/İ were folded to i above)
  if t ~ '\m(whatsapp|whatsap|watsapp|telegram|instagram|snapchat|viber|skype|discord)'
     or t ~ '\m(insta|wp)(''?(m|im|dan|den|da|de|ya|ye|yi|dayim|deyim|mdan|imden))?\M'
     or t ~ '\m(numaram|telefonum)'
     or t ~ '\m(t|wa)\.me/|\m(facebook|linkedin|tiktok)\.com/|\mmeet\.google\.com|\mzoom\.us' then
    return true;
  end if;

  return false;
end;
$$;

-- No photo, voice message or PDF could be sent before the first lesson: the
-- 13-digit upload time in every file's name looked like a phone number. Only
-- the name a PDF keeps after "--" is the sender's own text, so only that is
-- checked - and a file is one plain name inside the conversation's folder
-- (an address with "%2e%2e" led out of it).
create or replace function public.enforce_no_contact_sharing()
returns trigger
language plpgsql
as $$
declare
  already_booked boolean;
  v_prefix text;
  v_file text;
begin
  -- only what is being written now: marking an old message read isn't it
  if tg_op = 'UPDATE'
     and new.body is not distinct from old.body
     and new.attachment_url is not distinct from old.attachment_url then
    return new;
  end if;

  if new.attachment_url is not null then
    v_prefix := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/chat-attachments/'
      || new.conversation_id::text || '/';
    v_file := substr(new.attachment_url, length(v_prefix) + 1);
    if left(new.attachment_url, length(v_prefix)) <> v_prefix
       or v_file !~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,10}$' then
      raise exception 'attachment_url_invalid: an attachment must be a file uploaded to this conversation';
    end if;
    v_file := case when position('--' in v_file) > 0 then substr(v_file, position('--' in v_file) + 2) end;
  end if;

  select exists (
    select 1 from bookings b
    join conversations c on c.id = new.conversation_id
    where b.student_id = c.student_id
      and b.teacher_id = c.teacher_id::text
      and b.status = 'confirmed'
  ) into already_booked;
  if already_booked then
    return new;
  end if;

  if public.armus_has_contact_info(new.body) or public.armus_has_contact_info(v_file) then
    raise exception 'contact_sharing_blocked: iletisim bilgisi paylasimi ve platform disi iletisim, resmi bir ders satin alana kadar yasaktir';
  end if;

  return new;
end;
$$;

-- a blocked student (or a closed or locked account) can't write, but could still
-- change what was written in the last 15 minutes
create or replace function public.enforce_message_edit_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_is_admin boolean := coalesce((select p.is_admin from profiles p where p.id = auth.uid()), false);
  is_client boolean := coalesce(auth.role(), '') in ('anon', 'authenticated');
begin

  if new.sender_id is distinct from old.sender_id
    or new.conversation_id is distinct from old.conversation_id
    or new.created_at is distinct from old.created_at
    or new.corrected_of_id is distinct from old.corrected_of_id
    or new.reply_to_id is distinct from old.reply_to_id
  then
    raise exception 'message_locked: sender_id, conversation_id, created_at, corrected_of_id and reply_to_id cannot be changed after sending';
  end if;

  if is_client and not caller_is_admin and new.read_at is distinct from old.read_at then
    if auth.uid() = old.sender_id or old.read_at is not null then
      new.read_at := old.read_at;
    elsif new.read_at is not null then
      new.read_at := least(new.read_at, now());
    end if;
  end if;

  -- already deleted: only read_at may still change
  if old.deleted_at is not null then
    if new.deleted_at is distinct from old.deleted_at
      or new.body is distinct from old.body
      or new.attachment_url is distinct from old.attachment_url
      or new.attachment_type is distinct from old.attachment_type
      or new.edited_at is distinct from old.edited_at
    then
      raise exception 'message_deleted: a deleted message cannot be changed';
    end if;
    return new;
  end if;

  -- deleting
  if new.deleted_at is not null then
    if auth.uid() <> old.sender_id then
      raise exception 'message_delete_denied: only the sender can delete a message';
    end if;

    insert into message_edit_history (message_id, body, attachment_url, attachment_type, edited_at, kind)
    values (old.id, old.body, old.attachment_url, old.attachment_type, now(), 'delete');

    new.deleted_at := now();
    new.body := '';
    new.attachment_url := null;
    new.attachment_type := null;
    new.edited_at := old.edited_at;
    return new;
  end if;

  -- editing
  if new.body is distinct from old.body
    or new.attachment_url is distinct from old.attachment_url
    or new.attachment_type is distinct from old.attachment_type
  then

    if auth.uid() <> old.sender_id then
      raise exception 'message_edit_denied: only the sender can edit a message';
    end if;

    if is_client and not caller_is_admin and (
      coalesce((select p.is_banned or p.account_locked from profiles p where p.id = auth.uid()), false)
      or exists (
        select 1 from conversations c
        where c.id = old.conversation_id and public.is_pair_blocked(c.teacher_id, c.student_id)
      )
    ) then
      raise exception 'message_edit_denied: this conversation is closed';
    end if;

    if not caller_is_admin and old.created_at < now() - interval '15 minutes' then
      raise exception 'message_edit_expired: messages can only be edited within 15 minutes of sending';
    end if;

    insert into message_edit_history (message_id, body, attachment_url, attachment_type, edited_at, kind)
    values (old.id, old.body, old.attachment_url, old.attachment_type, now(), 'edit');

    new.edited_at := now();
  elsif is_client and new.edited_at is distinct from old.edited_at then
    -- no edit, no new edited_at (and it can't be cleared)
    new.edited_at := old.edited_at;
  end if;

  return new;
end;
$$;

-- === 8. LESSON REMINDER ===============================================
-- the phone/browser notification is marked on its own: with both emails
-- failing, every retry sent it again
alter table public.bookings add column if not exists reminder_push_sent boolean not null default false;
create or replace function public.bookings_reset_notices_on_move()
returns trigger
language plpgsql
as $$
begin
  new.dst_notice_sent := false;
  new.reminder_student_sent := false;
  new.reminder_teacher_sent := false;
  new.reminder_push_sent := false;
  return new;
end;
$$;

-- === 9. NEWSLETTER ====================================================
-- the form on the home page never saved anything: adding a row "unless it's
-- already there" also needs the right to read the list, which only admins
-- have (and should have)
create or replace function public.subscribe_newsletter(p_email text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_email is null or length(p_email) > 254 or trim(p_email) !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'invalid email';
  end if;
  if (select count(*) from newsletter_subscribers where created_at > now() - interval '1 hour') >= 200 then
    raise exception 'too many sign-ups, try again later';
  end if;
  insert into newsletter_subscribers (email) values (lower(trim(p_email)))
  on conflict (email) do nothing;
end;
$$;

revoke all on function public.subscribe_newsletter(text) from public;
grant execute on function public.subscribe_newsletter(text) to anon, authenticated;
-- the function is the only way in: with the open policy, one request could
-- add as many rows as it liked, without an account
drop policy if exists "newsletter_subscribers_insert_anyone" on public.newsletter_subscribers;

-- === 10. LIMITS =======================================================
-- A limit checked per row, against what was there before the request, let one
-- request with 3,000 messages through (each one an email and a push). As
-- "volatile" it also counts the rows of the same request; the lock makes
-- parallel requests wait for each other.
create or replace function public.messages_under_rate_limit()
returns boolean
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('armus-msg:' || coalesce(auth.uid()::text, ''), 0));
  return (
    select count(*) from messages m2
    where m2.sender_id = auth.uid() and m2.created_at > now() - interval '1 hour'
  ) < 120;
end;
$$;
alter function public.client_errors_recent_count(text, text) volatile;
alter function public.client_errors_recent_total() volatile;

create or replace function public.client_errors_stamp()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.client_ip := public.armus_request_ip();
  new.message := left(new.message, 1000);
  new.page_url := left(new.page_url, 500);
  new.user_agent := left(new.user_agent, 400);
  new.created_at := now();
  return new;
end;
$$;

-- How much one account may upload: files stay (they are evidence for
-- reports), so any new account could fill the storage. Counted by the
-- person's own id in the file's path.
create or replace function public.may_upload(p_bucket text)
returns boolean
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid text := auth.uid()::text;
  v_files bigint;
  v_bytes numeric;
begin
  if v_uid is null then
    return false;
  end if;
  if public.is_admin() then
    return true;
  end if;
  if not public.email_ok(auth.uid())
     or exists (select 1 from profiles where id = auth.uid() and is_banned) then
    return false;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('armus-upload:' || v_uid, 0));
  select count(*), coalesce(sum((o.metadata ->> 'size')::numeric), 0) into v_files, v_bytes
  from storage.objects o
  where o.bucket_id = p_bucket
    and o.created_at > now() - case when p_bucket = 'teacher-uploads' then interval '30 days' else interval '1 day' end
    and case when p_bucket = 'teacher-uploads'
      then (storage.foldername(o.name))[1] = v_uid
      else left(storage.filename(o.name), 37) = v_uid || '-' end;
  return v_files < case when p_bucket = 'teacher-uploads' then 60 else 150 end
    and v_bytes < 300 * 1024 * 1024;
end;
$$;
revoke all on function public.may_upload(text) from public, anon;
grant execute on function public.may_upload(text) to authenticated;

drop policy if exists "teacher_uploads_insert_authenticated" on storage.objects;
create policy "teacher_uploads_insert_authenticated"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'teacher-uploads'
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.may_upload('teacher-uploads')
  );

drop policy if exists "chat_attachments_insert_authenticated" on storage.objects;
create policy "chat_attachments_insert_authenticated"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'chat-attachments'
    and exists (
      select 1 from public.conversations c
      where c.id::text = (storage.foldername(objects.name))[1]
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
        and not public.is_pair_blocked(c.teacher_id, c.student_id)
    )
    and left(storage.filename(name), 37) = auth.uid()::text || '-'
    and public.may_upload('chat-attachments')
  );

-- a deleted message's file stays as evidence, but the other person could
-- still find it by listing the conversation's folder: only the uploader and
-- admins list now (opening a file by its address needs no permission)
drop policy if exists "chat_attachments_select_authenticated" on storage.objects;
create policy "chat_attachments_select_authenticated"
  on storage.objects for select
  to authenticated
  using (bucket_id = 'chat-attachments' and (auth.uid() = owner or public.is_admin()));

-- rows per person per day, and text sizes, where there was no limit at all
create or replace function public.cap_user_rows()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  if coalesce(auth.role(), '') <> 'authenticated' or public.is_admin() then
    return new;
  end if;
  if tg_table_name = 'support_tickets' then
    new.created_at := now();
    new.updated_at := now();
    new.subject := left(new.subject, 200);
    select count(*) into n from support_tickets
    where teacher_id = auth.uid() and created_at > now() - interval '1 day';
    if n >= 10 then
      raise exception 'too_many_rows: support tickets';
    end if;
  elsif tg_table_name = 'support_ticket_messages' then
    new.created_at := now();
    new.body := left(new.body, 5000);
    select count(*) into n from support_ticket_messages
    where sender_id = auth.uid() and created_at > now() - interval '1 day';
    if n >= 100 then
      raise exception 'too_many_rows: ticket messages';
    end if;
  elsif tg_table_name = 'vocab_entries' then
    new.created_at := now();
    new.term := left(new.term, 200);
    new.meaning := left(new.meaning, 1000);
    new.category := left(new.category, 60);
    select count(*) into n from vocab_entries
    where student_id = new.student_id and created_at > now() - interval '1 day';
    if n >= 300 then
      raise exception 'too_many_rows: words';
    end if;
  elsif tg_table_name = 'messages' then
    if length(new.body) > 10000 then
      raise exception 'message_too_long';
    end if;
  elsif tg_table_name = 'reviews' then
    -- a review dated in the future stayed on top of the list
    new.created_at := now();
    new.comment := left(new.comment, 2000);
  end if;
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['support_tickets', 'support_ticket_messages', 'vocab_entries', 'messages', 'reviews'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_cap_user_rows', t);
    execute format('create trigger %I before insert on public.%I for each row execute function public.cap_user_rows()', t || '_cap_user_rows', t);
  end loop;
end;
$$;

create or replace function public.register_expo_push_token(p_token text, p_platform text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  if p_token is null or length(p_token) > 200 or p_token !~ '^(Exponent|Expo)PushToken\[[^]]+\]$' then
    raise exception 'invalid push token';
  end if;
  insert into expo_push_tokens (user_id, token, platform)
  values (auth.uid(), p_token, left(p_platform, 20))
  on conflict (token) do update
    set user_id = excluded.user_id, platform = excluded.platform, updated_at = now();
  -- the ten phones used last
  delete from expo_push_tokens where id in (
    select id from expo_push_tokens where user_id = auth.uid() order by updated_at desc, id offset 10
  );
end;
$$;

-- === 11. WHO MAY ASK AND WHO MAY WRITE ================================
-- "no signed-in user" was meant for the server, but it is also true for
-- every logged-out visitor: anyone could ask which teachers a student has
-- booked and who has blocked them
create or replace function public.teacher_may_contact_student(target_student_id uuid, acting_teacher_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select ((auth.uid() is null and coalesce(auth.role(), '') <> 'anon')
    or coalesce(auth.uid() in (target_student_id, acting_teacher_id), false) or public.is_admin())
  and exists (
    select 1 from profiles p
    where p.id = target_student_id and p.role = 'student'
  )
  and (
    public.is_admin()
    or exists (
      select 1 from bookings b
      where b.student_id = target_student_id
        and b.teacher_id = acting_teacher_id::text
    )
  );
$$;

create or replace function public.is_pair_blocked(p_teacher_id uuid, p_student_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select ((auth.uid() is null and coalesce(auth.role(), '') <> 'anon')
    or coalesce(auth.uid() in (p_teacher_id, p_student_id), false) or public.is_admin())
  and exists (
    select 1 from blocked_students bs
    where bs.teacher_id = p_teacher_id and bs.student_id = p_student_id
  );
$$;

-- a name is seen before any message, and nothing checked it for a phone
-- number; a photo's address with ".." could point at another account's file,
-- which that account can swap after the approval
create or replace function public.profiles_guard_name_media()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    -- never the reason a sign-up fails (Google may send an address as the
    -- name): the account starts without one and is asked for it
    if public.armus_has_contact_info(new.name) then
      new.name := '';
    end if;
    new.name := left(new.name, 100);
    return new;
  end if;
  if coalesce(auth.role(), '') not in ('anon', 'authenticated') or public.is_admin() then
    return new;
  end if;
  if new.name is distinct from old.name
     and (length(new.name) > 100 or public.armus_has_contact_info(new.name)) then
    raise exception 'name_invalid: a name cannot contain contact details';
  end if;
  if (new.photo_url is distinct from old.photo_url and new.photo_url ~* '(\.\.|%2e|%2f|%5c|\\)')
     or (new.video_url is distinct from old.video_url and new.video_url ~* '(\.\.|%2e|%2f|%5c|\\)')
     or (new.certificate_file_url is distinct from old.certificate_file_url and new.certificate_file_url ~* '(\.\.|%2e|%2f|%5c|\\)') then
    raise exception 'media_url_invalid: photos, videos and certificates must be uploaded to ARMUS';
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_guard_name_media on public.profiles;
create trigger profiles_guard_name_media
  before insert or update of name, photo_url, video_url, certificate_file_url on public.profiles
  for each row execute function public.profiles_guard_name_media();

-- a closed or locked account can't write, but could still open conversations
-- (its name then showed in the teachers' lists)
create or replace function public.conversations_open_account()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') = 'authenticated' and exists (
    select 1 from profiles where id = auth.uid() and (is_banned or account_locked)
  ) then
    raise exception 'account_closed: this account cannot start a conversation';
  end if;
  return new;
end;
$$;
drop trigger if exists conversations_open_account on public.conversations;
create trigger conversations_open_account
  before insert on public.conversations
  for each row execute function public.conversations_open_account();

-- the chat has a block button now, and the ARMUS team writes to teachers
-- from an ordinary conversation
create or replace function public.blocked_students_not_admin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from profiles where id = new.student_id and is_admin) then
    raise exception 'cannot_block_admin: the ARMUS team cannot be blocked';
  end if;
  return new;
end;
$$;
drop trigger if exists blocked_students_not_admin on public.blocked_students;
create trigger blocked_students_not_admin
  before insert on public.blocked_students
  for each row execute function public.blocked_students_not_admin();

-- === 12. WHAT THE ADMIN SEES ==========================================
-- a complaint could be filed under anyone's name, as often as one liked: the
-- name is the account's own now, and one without a lesson names nobody else
create or replace function public.reset_submitted_admin_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_role text;
begin
  if not (coalesce(auth.role(), '') in ('anon', 'authenticated') and not public.is_admin()) then
    return new;
  end if;
  if tg_table_name = 'attendance_reports' then
    new.teacher_explanation := null;
    new.explained_at := null;
    new.resolved_at := null;
    new.resolved_by := null;
    new.created_at := now();
    new.student_note := left(new.student_note, 2000);
  elsif tg_table_name = 'disputes' then
    select p.name, p.role into v_name, v_role from profiles p where p.id = new.reporter_id;
    new.reporter_name := coalesce(nullif(trim(v_name), ''), '-');
    if new.booking_id is null then
      new.reporter_role := coalesce(v_role, new.reporter_role);
      new.other_party_name := null;
    end if;
    new.subject := left(new.subject, 200);
    new.description := left(new.description, 5000);
    new.status := 'open';
    new.admin_notes := null;
    new.resolved_at := null;
    new.created_at := now();
    perform pg_advisory_xact_lock(hashtextextended('armus-dispute:' || new.reporter_id::text, 0));
    if (select count(*) from disputes d where d.reporter_id = new.reporter_id and d.status <> 'resolved') >= 10 then
      raise exception 'too_many_rows: open complaints';
    end if;
  elsif tg_table_name = 'withdrawal_requests' then
    new.admin_note := null;
    new.processed_at := null;
    new.processed_by := null;
    new.requested_at := now();
  elsif tg_table_name = 'message_reports' then
    new.status := 'open';
    new.resolved_at := null;
    new.resolved_by := null;
    new.created_at := now();
    new.note := left(new.note, 1000);
  end if;
  return new;
end;
$$;

-- An application changed after the admin opened it was approved with text
-- nobody had read. Every change moves applied_at, and the approval button
-- already refuses when that isn't the one on the admin's screen.
create or replace function public.profiles_touch_application()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  -- set by the teacher's everyday use, not part of the application
  v_other constant text[] := array[
    'applied_at', 'last_active_at', 'is_online', 'updated_at', 'timezone',
    'weekly_availability', 'availability_dates', 'calendar_token', 'income_goal', 'weekly_lesson_goal', 'min_booking_notice_hours'];
begin
  if new.status is distinct from 'pending' or new.role <> 'teacher'
     or coalesce(auth.role(), '') <> 'authenticated' or public.is_admin() then
    return new;
  end if;
  if (to_jsonb(new) - v_other) is distinct from (to_jsonb(old) - v_other) then
    new.applied_at := clock_timestamp();
  else
    new.applied_at := old.applied_at;
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_touch_application on public.profiles;
create trigger profiles_touch_application
  before update on public.profiles
  for each row execute function public.profiles_touch_application();

-- the owners' log also gets an admin's changes to their own account, to the
-- site settings and to the homepage reviews
create or replace function public.log_admin_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  changed text;
  v_new jsonb := case when tg_op = 'DELETE' then '{}'::jsonb else to_jsonb(new) end;
  v_old jsonb := case when tg_op = 'INSERT' then '{}'::jsonb else to_jsonb(old) end;
begin
  if auth.uid() is null or not public.is_admin() then
    return coalesce(new, old);
  end if;
  select string_agg(k, ',' order by k) into changed
  from jsonb_object_keys(v_old || v_new) k
  where (v_new -> k) is distinct from (v_old -> k)
    and k not in ('last_active_at', 'is_online', 'updated_at', 'timezone');
  if changed is null then
    return coalesce(new, old);
  end if;
  insert into admin_actions (admin_name, action, target_type, target_id, target_label, details)
  values (
    '',
    case tg_op when 'UPDATE' then 'db_update' when 'INSERT' then 'db_insert' else 'db_delete' end,
    tg_table_name,
    coalesce((v_old || v_new) ->> 'id', (v_old || v_new) ->> 'key', ''),
    case when tg_table_name = 'profiles' then v_new ->> 'name' end,
    left(changed, 500)
  );
  return coalesce(new, old);
end;
$$;
drop trigger if exists site_settings_log_admin_change on public.site_settings;
create trigger site_settings_log_admin_change
  after insert or update or delete on public.site_settings
  for each row execute function public.log_admin_change();
drop trigger if exists testimonials_log_admin_change on public.testimonials;
create trigger testimonials_log_admin_change
  after insert or update or delete on public.testimonials
  for each row execute function public.log_admin_change();

-- check: one row, every column true
select
  to_regprocedure('public.cancel_booking_with_credit(uuid,text,boolean,boolean,integer,boolean)') is not null as cancel_ok,
  exists (select 1 from pg_trigger where tgname = 'guard_social_link') as social_guard_ok,
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'pending_payments' and column_name = 'teacher_timezone') as payment_zone_ok,
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'bookings' and column_name = 'reminder_push_sent') as reminder_ok,
  not exists (select 1 from public.profiles where public.armus_known_timezone(timezone) is null) as timezones_ok,
  public.armus_has_contact_info('0532_111_22_33') and not public.armus_has_contact_info('YDS 2023, 2024, 2025 14.00-15.00') as filter_ok,
  exists (select 1 from pg_policies where schemaname = 'storage' and policyname = 'teacher_uploads_insert_authenticated' and with_check like '%may_upload%') as upload_ok,
  exists (select 1 from pg_trigger where tgname = 'profiles_touch_application') as application_ok,
  not exists (select 1 from public.profiles where concat(photo_url, video_url, certificate_file_url) ~* '(\.\.|%2e)') as media_ok;
