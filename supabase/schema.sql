-- ARMUS database schema (Supabase / Postgres)
-- Run this once in Supabase Dashboard -> SQL Editor -> New query -> Run

-- === PROFILES ===================================================
-- One row per user, extending Supabase Auth (auth.users).
-- Students only use the first few columns; teacher-only columns
-- stay null until the user applies as a teacher.

create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  name text not null,
  role text not null check (role in ('student', 'teacher')),
  is_admin boolean not null default false,
  -- migration_116.sql: the people who own the company. An owner is also
  -- an admin; on top of that only an owner reads the admin log and
  -- gives or removes admin rights (see enforce_owner_lock)
  is_owner boolean not null default false,
  city text,

  -- teacher application fields
  country text,
  subject_taught text,
  title text,
  languages jsonb,
  phone text,
  age_confirmed boolean,
  -- these three are normally whatever a real Supabase Storage upload
  -- returned, but nothing else stops a user writing an arbitrary string
  -- here directly (armusUpdateOwnProfile has no field allowlist, RLS
  -- only checks ownership) - the client (armusSafeUrl, i18n.js) builds
  -- an <img src="...">/<video src="..."> straight from this value via a
  -- template literal, so a string like
  -- 'https://x.com/a.jpg" onerror="...' broke out of that attribute and
  -- ran arbitrary JS in whoever viewed it (an admin reviewing a brand
  -- new application, most importantly). These constraints mirror
  -- armusSafeUrl's own rule so a write path that forgets to use it can't
  -- reopen the hole.
  photo_url text check (photo_url is null or (photo_url ~ '^https://' and photo_url !~ '[\s"''<>`]')),
  has_certificate boolean,
  certificate_name text,
  certificate_years text,
  certificate_file_url text check (certificate_file_url is null or (certificate_file_url ~ '^https://' and certificate_file_url !~ '[\s"''<>`]')),
  certificate_file_name text,
  has_education boolean,
  university text,
  degree_type text,
  graduation_year text,
  specialization text,
  bio text,
  video_url text check (video_url is null or (video_url ~ '^https://' and video_url !~ '[\s"''<>`]')),
  availability text,
  -- dashboard.html's own price-change form only ever rejects 0/NaN
  -- (`Number(...) || 0`), not a negative value - nothing stopped a
  -- teacher from submitting a negative price into pending_changes, which
  -- admin.html's approval handler applies unfiltered. create-payment
  -- re-validates price > 0 before ever charging a student, so this was
  -- never chargeable, but a negative price would still show broken on
  -- the teacher's own public listing until someone tried to book them.
  price numeric check (price is null or price > 0),
  status text check (status in ('pending', 'approved', 'rejected')),
  applied_at timestamptz,
  weekly_availability jsonb,
  pending_changes jsonb,

  -- migration_71.sql: a shareable code ("give a friend, get a free
  -- lesson" referral program - see the REFERRALS section further down).
  -- Deterministic from the row's own id (10 hex chars), not declared
  -- UNIQUE - handle_new_user runs inside the auth.users insert
  -- transaction, and a uniqueness failure there would break signup
  -- itself over what is, at 10 hex chars, an astronomically unlikely
  -- collision; resolve_referral_code() just takes the first match.
  referral_code text,

  created_at timestamptz not null default now()
);

create index profiles_referral_code_idx on profiles (referral_code);

-- === BOOKINGS ====================================================

-- teacher_id is plain text, not a FK: demo teachers (teachers-data.js)
-- aren't real Supabase users, only real self-registered ones are.

create table bookings (
  id uuid primary key default gen_random_uuid(),
  -- migration_141.sql: no foreign key - a student who deletes their
  -- account leaves their lessons behind (as "Silinmiş hesap") so the
  -- teacher's earnings keep them; see close_deleted_student_lessons
  student_id uuid not null,
  student_name text not null,
  teacher_id text not null,
  teacher_name text not null,
  type text not null check (type in ('trial', 'lesson')),
  lesson_date date not null,
  lesson_time text not null,
  price numeric not null,
  created_at timestamptz not null default now()
);

-- whether the "your lesson starts soon" reminder email (send-lesson-reminder
-- Edge Function, fired by the armus-lesson-reminders cron job at the
-- bottom of this file) has already gone out for this booking
alter table bookings add column if not exists reminder_sent boolean not null default false;

-- same idea, for the "leave a review" email sent to the student a bit
-- after the lesson ends (send-review-reminder Edge Function, fired by
-- the armus-review-reminders cron job at the bottom of this file)
alter table bookings add column if not exists review_email_sent boolean not null default false;

-- soft-cancellation (see cancel-booking Edge Function) - a student
-- cancelling >= 12 hours before the lesson gets it back as a lesson
-- credit, a teacher/admin cancelling always does, a late student
-- cancellation does not. No client-facing update policy touches these
-- columns; only cancel-booking (service role) ever writes them.
alter table bookings add column if not exists status text not null default 'confirmed' check (status in ('confirmed', 'cancelled'));
alter table bookings add column if not exists cancelled_at timestamptz;
alter table bookings add column if not exists cancelled_by text check (cancelled_by in ('student', 'teacher', 'admin'));
alter table bookings add column if not exists refunded boolean not null default false;
-- migration_105.sql: "Cancelled and Paid" - the student cancelled inside
-- the 12-hour window, so nothing went back to them and a regular lesson
-- is paid to the teacher as if it had happened (dashboard.html/admin.html
-- earnings; a late-cancelled trial's fee stays with ARMUS, same as any
-- unconverted trial). Not backfilled - earlier late cancellations
-- happened under the old policy, where the teacher wasn't paid.
alter table bookings add column if not exists late_cancel boolean not null default false;
-- migration_106.sql: an upheld teacher no-show report cancelled this
-- lesson and returned it to the student (handle_attendance_report_resolution
-- -> refund_teacher_no_show_lesson) - it never happened, so it's out of
-- the teacher's pay too. Lets my-lessons/dashboard/admin say why.
alter table bookings add column if not exists teacher_no_show boolean not null default false;
-- migration_107.sql: a teacher's own cancellation, counted toward their
-- 3-per-month cap (bookings_enforce_teacher_cancel_limit, end of file)
alter table bookings add column if not exists counts_as_teacher_cancel boolean not null default false;
-- migration_112.sql: a teacher's cancellation less than 12 hours before
-- the lesson weighs 2 toward the cap
alter table bookings add column if not exists cancel_weight smallint not null default 1
  check (cancel_weight between 1 and 2);
-- migration_112.sql: an admin-confirmed technical problem on the teacher's
-- side cut the lesson short - cancelled and given back to the student
alter table bookings add column if not exists technical_issue boolean not null default false;
-- migration_112.sql: the teacher's pay for this lesson waits on a chargeback
alter table bookings add column if not exists payout_hold boolean not null default false;
-- migration_112.sql: the daylight-saving notice for this lesson went out
alter table bookings add column if not exists dst_notice_sent boolean not null default false;

-- which IANA zone lesson_date/lesson_time (above) is wall-clock time IN -
-- a snapshot of the teacher's profiles.timezone at booking time (see
-- create-payment/payment-callback and the TIMEZONES section further
-- down this file for profiles.timezone itself). Declared here, ahead of
-- that section, only because reviews_insert_own_student below already
-- needs it.
alter table bookings add column if not exists teacher_timezone text not null default 'Europe/Istanbul';

-- migration_137.sql: how long the lesson is - 50, or 25 for a trial the
-- student chose short (half the price, create-payment)
alter table bookings add column if not exists duration_minutes smallint not null default 50;
alter table bookings drop constraint if exists bookings_duration_minutes_check;
alter table bookings
  add constraint bookings_duration_minutes_check
  check (duration_minutes in (25, 50) and (duration_minutes = 50 or type = 'trial'));

-- stops two different bookings ever existing for the same teacher at
-- the same date+time - partial so a cancelled row at an old slot never
-- blocks a later (re-)booking of that same slot (see migration_35.sql)
create unique index if not exists bookings_teacher_slot_unique
  on bookings (teacher_id, lesson_date, lesson_time)
  where status <> 'cancelled';

-- migration_103.sql: the unique index above only ever stopped the EXACT
-- same (teacher_id, lesson_date, lesson_time) tuple - a lesson runs 50
-- minutes (ARMUS_LESSON_MINUTES, bookings.js) on a 30-minute slot grid,
-- so a lesson at 10:00 (until 10:50) genuinely overlaps one at 10:30
-- (10:30-11:20) without ever colliding on that exact tuple. A trigger,
-- not an RLS policy, for the same reason as enforce_teacher_block below:
-- bookings has no client-facing insert policy at all - every booking is
-- written by a service-role Edge Function. Raises with a custom AR001
-- SQLSTATE so create-payment/payment-callback can treat it exactly like
-- the existing 23505 (exact-slot-taken) case.
create or replace function public.enforce_no_overlapping_bookings()
returns trigger
language plpgsql
as $$
declare
  new_start timestamptz;
  new_end timestamptz;
begin

  if new.status = 'cancelled' then
    return new;
  end if;

  -- migration_137.sql: each lesson at its own length (a 25-minute trial)
  new_start := (new.lesson_date + new.lesson_time::time) at time zone new.teacher_timezone;
  new_end := new_start + make_interval(mins => coalesce(new.duration_minutes, 50));

  if exists (
    select 1 from bookings b
    where b.teacher_id = new.teacher_id
      and b.id is distinct from new.id
      and b.status <> 'cancelled'
      and b.lesson_date between new.lesson_date - 1 and new.lesson_date + 1
      and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone < new_end
      and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
          + make_interval(mins => coalesce(b.duration_minutes, 50)) > new_start
  ) then
    raise exception using errcode = 'AR001', message = 'overlapping_booking: bu ogretmenin bu saat araliginda baska bir dersi var';
  end if;

  return new;
end;
$$;

-- migration_107.sql: also on a move (reschedule-booking)
create trigger bookings_enforce_no_overlap
  before insert or update of lesson_date, lesson_time on bookings
  for each row execute procedure public.enforce_no_overlapping_bookings();

-- === PENDING PAYMENTS ============================================
-- Sits in front of "bookings": create-payment (Edge Function) writes a
-- row here and sends the student to iyzico's hosted checkout; only
-- payment-callback (Edge Function, after re-checking the charge with
-- iyzico itself) turns a row here into a real "bookings" row. RLS is on
-- with zero policies on purpose - only the service role (used by both
-- Edge Functions) can ever touch this table; client-side code has no
-- access at all. See migration_22.sql and supabase/functions/.

create table pending_payments (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null unique,
  iyzico_token text,
  -- set once the payment succeeds - needed later to refund this exact
  -- charge if the booking gets cancelled (see cancel-booking)
  iyzico_payment_id text,
  iyzico_payment_transaction_id text,
  student_id uuid not null references profiles(id) on delete cascade,
  student_name text not null,
  teacher_id text not null,
  teacher_name text not null,
  -- migration_29.sql: 'package' (a one-time bulk purchase of N lesson
  -- credits with one teacher, not a real recurring subscription) was
  -- applied to the live database but this constraint, and the two
  -- nullability changes plus the quantity column below, were never
  -- folded back into this file - a fresh install from schema.sql alone
  -- would reject every package purchase outright and create-payment's
  -- own package insert (which sets quantity, no lesson_date/lesson_time)
  -- would fail on both the missing column and the NOT NULL columns.
  type text not null check (type in ('trial', 'lesson', 'package')),
  -- a package purchase has no specific lesson date/time - it just
  -- grants credits, booked later like any other credit-covered lesson
  lesson_date date,
  lesson_time text,
  -- how many lesson_credits a 'package' type payment grants once it succeeds
  quantity integer,
  price numeric not null,
  -- 'processing' is a short-lived claim state: payment-callback flips a
  -- row into it atomically (status = 'pending'/'failed' -> 'processing')
  -- before doing any real work, so a concurrent second callback for the
  -- same token (iyzico can genuinely call back more than once) can't
  -- also pass that check and create a second booking / grant a second
  -- batch of lesson credits for what was really one charge.
  -- 'slot_taken' and 'time_passed' (migration_84.sql) are both fully
  -- resolved outcomes where the charge succeeded but no booking row was
  -- made - the buyer got a lesson credit instead; 'paid_no_booking' is
  -- reserved for a genuine write failure that still needs manual
  -- follow-up.
  -- 'expired' (migration_110.sql): the reconcile run found this checkout
  -- never paid (see payment-callback)
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'succeeded', 'failed', 'paid_no_booking', 'slot_taken', 'time_passed', 'expired')),
  booking_id uuid references bookings(id),
  created_at timestamptz not null default now(),
  -- migration_110.sql: a card top-up on a lesson credit charges only the
  -- difference (price); booking_price is what the lesson itself costs.
  -- credit_id (the credit it tops up) is added after lesson_credits below.
  booking_price numeric,
  -- the armus-reconcile-payments cron looks at each unsettled row once
  last_reconciled_at timestamptz,
  -- package lessons refunded to the card (package-credits)
  refunded_amount numeric not null default 0,
  -- migration_112.sql: the card (first 6 + last 4 digits, from iyzico)
  -- and the buyer's IP - fraud checks (admin_fraud_flags)
  card_fingerprint text,
  client_ip text,
  -- the student agreed that the right of withdrawal ends once a lesson starts
  withdrawal_consent_at timestamptz,
  -- a bank chargeback the admin recorded (admin_record_chargeback)
  chargeback_at timestamptz,
  chargeback_note text,
  chargeback_outcome text check (chargeback_outcome is null or chargeback_outcome in ('won', 'lost'))
);

alter table pending_payments enable row level security;

-- === REVIEWS =====================================================

create table reviews (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references bookings(id) on delete cascade,
  teacher_id text not null,
  student_id uuid not null references profiles(id) on delete cascade,
  student_name text not null,
  stars smallint not null check (stars between 1 and 5),
  comment text,
  created_at timestamptz not null default now()
);

-- === AUTO-CREATE PROFILE ON SIGNUP ===============================
-- Runs whenever someone signs up via Supabase Auth; reads name/role
-- out of the signUp() call's options.data and creates their profile row.

create function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, name, role, city, referral_code)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'name', ''),
    coalesce(new.raw_user_meta_data->>'role', 'student'),
    new.raw_user_meta_data->>'city',
    upper(left(replace(new.id::text, '-', ''), 10))
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- migration_90.sql: changing your email in Settings only ever updated
-- auth.users.email (Supabase Auth's own updateUser({email}) flow, after
-- confirmation) - profiles.email, the column every email-sending code
-- path in this app actually reads, never followed, and was itself
-- locked against a direct client write (email_lock below). From the
-- moment someone confirmed a new email, every notification for that
-- account silently kept going to the old, abandoned address forever.
-- Reuses mark_email_verified's own bypass flag
-- (armus.email_verification_update) to get past that same lock for
-- this one legitimate, system-initiated write.
create or replace function public.sync_profile_email()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email is distinct from old.email then
    perform set_config('armus.email_verification_update', 'on', true);
    update public.profiles set email = new.email where id = new.id;
  end if;
  return new;
end;
$$;

create trigger on_auth_user_email_updated
  after update of email on auth.users
  for each row execute procedure public.sync_profile_email();

-- migration_117.sql: the sign-in email can't be changed. A teacher or
-- student keeps the address they signed up with; Settings / Profil no
-- longer offer it, and this refuses both Supabase Auth's updateUser({
-- email }) request (auth.users.email_change) and any change to
-- auth.users.email. An owner who must move an account to a new address
-- does it in the SQL editor inside one transaction after
-- select set_config('armus.allow_email_change', 'on', true);
create or replace function public.block_email_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- the owner's own SQL-editor fix (see above) - never set by app code
  if coalesce(current_setting('armus.allow_email_change', true), '') = 'on' then
    return new;
  end if;

  -- updateUser({ email }) asking for a new address
  if coalesce(new.email_change, '') <> '' and new.email_change is distinct from old.email_change then
    raise exception 'email_change_locked: the sign-in email of an account cannot be changed';
  end if;

  -- the address itself (first-time set on a brand-new row is fine)
  if old.email is not null and new.email is distinct from old.email then
    raise exception 'email_change_locked: the sign-in email of an account cannot be changed';
  end if;

  return new;
end;
$$;

drop trigger if exists before_auth_user_email_change on auth.users;
create trigger before_auth_user_email_change
  before update on auth.users
  for each row execute procedure public.block_email_change();

-- === LESSON CREDITS =================================================
-- Replaces "cancel = money back" with "cancel = a lesson owed back".
-- cancel-booking grants one when a cancellation is refund-eligible (see
-- its own comment for exactly which cancellations qualify), tied to the
-- teacher of the cancelled lesson:
--   - booking a new lesson (trial or regular) with that SAME teacher:
--     the credit covers it fully, no charge at all
--   - booking with a DIFFERENT teacher: the credit only covers a trial
--     lesson with them, not a full-price lesson
-- create-payment looks up available credits and applies one automatically
-- when the booking qualifies; there is no card refund and no cash value -
-- an unused credit is only ever a lesson, never money.

create table lesson_credits (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references profiles(id) on delete cascade,
  teacher_id text not null,
  teacher_name text not null,
  -- migration_110.sql: 'reserved' while a card top-up for it is being
  -- paid (reserved_payment_id), 'refunded' once a package lesson's share
  -- went back to the card (package-credits)
  status text not null default 'available',
  source_booking_id uuid references bookings(id) on delete set null,
  used_booking_id uuid references bookings(id) on delete set null,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  -- migration_110.sql: what this lesson was paid for. With its own teacher
  -- it covers a lesson at this price; with another teacher (a trial) it's
  -- worth this much - a dearer trial is topped up by card. null = an older
  -- credit that couldn't be matched to a payment: covers in full.
  value numeric,
  -- where it came from: 'package', 'refund' (a lesson that came back),
  -- 'payment_issue' (paid, but the booking couldn't be made), 'referral'
  source text,
  -- the payment behind it (a package's, for refunds)
  pending_payment_id uuid references pending_payments(id) on delete set null,
  reserved_payment_id uuid references pending_payments(id) on delete set null,
  -- moved from a stranded package to another teacher: worth `value`
  -- with them (not price-locked like a credit with its own teacher)
  transferred_at timestamptz,
  refunded_at timestamptz,
  -- migration_112.sql: 6 months after it's issued (set_lesson_credit_expiry),
  -- 'expired' after that; 'forfeited' when the student is banned or loses
  -- a chargeback
  expires_at timestamptz,
  expiry_reminder_sent_at timestamptz,
  constraint lesson_credits_status_check check (status in ('available', 'used', 'reserved', 'refunded', 'expired', 'forfeited')),
  constraint lesson_credits_value_check check (value is null or value >= 0),
  constraint lesson_credits_source_check check (source is null or source in ('package', 'refund', 'payment_issue', 'referral'))
);

alter table pending_payments add column credit_id uuid references lesson_credits(id) on delete set null;

-- migration_137.sql: the lesson's length, handed on to the booking
-- (payment-callback) - 25 only for a short trial
alter table pending_payments add column if not exists duration_minutes smallint not null default 50;
alter table pending_payments drop constraint if exists pending_payments_duration_minutes_check;
alter table pending_payments
  add constraint pending_payments_duration_minutes_check
  check (duration_minutes in (25, 50));

alter table lesson_credits enable row level security;

create policy "lesson_credits_select_own" on lesson_credits
  for select
  using (auth.uid() = student_id);

-- lesson_credits_select_teacher/lesson_credits_select_admin (migration_30.sql)
-- are declared further down, right after public.is_admin() exists to
-- reference (that function isn't defined until the ROW LEVEL SECURITY
-- section below) - see the comment there for why they're needed.

-- === REFERRALS ========================================================
-- migration_71.sql: "give a friend, get a free lesson". Bare table here;
-- its RLS policies, resolve_referral_code(), and the reward trigger are
-- declared further down for the same reason as lesson_credits' own
-- deferred policies - they need public.is_admin()/bookings' full shape,
-- neither of which exists yet at this point in the file.

create table referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references profiles(id) on delete cascade,
  referred_id uuid not null unique references profiles(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'rewarded')),
  rewarded_booking_id uuid references bookings(id) on delete set null,
  created_at timestamptz not null default now(),
  rewarded_at timestamptz,
  constraint referrals_no_self_referral check (referrer_id <> referred_id)
);

alter table referrals enable row level security;

-- === EMAIL VERIFICATION (SIGNUP) ===================================
-- A 6-digit code emailed via Resend (send-verification-email Edge
-- Function) right after signup; verify-email-code checks it and flips
-- profiles.email_verified. RLS is on with zero policies on purpose -
-- only those two Edge Functions (service role) ever touch this table.

alter table profiles add column if not exists email_verified boolean not null default false;

-- verify-email-code's only legitimate way to flip email_verified
-- (migration_77.sql) - a raw client/table update to this column is
-- blocked by enforce_teacher_profile_lock below. Deliberately not
-- granted to anon/authenticated: only reachable over a service-role
-- connection, same as verify-email-code's own SUPABASE_SERVICE_ROLE_KEY use.
create or replace function public.mark_email_verified(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform set_config('armus.email_verification_update', 'on', true);
  update profiles set email_verified = true where id = p_user_id;
end;
$$;

revoke all on function public.mark_email_verified(uuid) from public, anon, authenticated;

-- === ATTENDANCE (migration_41.sql) =================================
-- Teacher hide/ban state driven by student-reported no-shows/lateness
-- (attendance_reports, declared further down where bookings/disputes
-- already exist) - declared here, ahead of enforce_teacher_profile_lock
-- below, which locks these columns down.
alter table profiles add column if not exists hidden_from_new_students boolean not null default false;
alter table profiles add column if not exists hidden_reason text;
alter table profiles add column if not exists hidden_at timestamptz;
-- when set and in the future, the teacher is hidden from EVERYONE (not
-- just new students) - the harsher, repeated-violation tier
alter table profiles add column if not exists hidden_until timestamptz;
alter table profiles add column if not exists is_banned boolean not null default false;
alter table profiles add column if not exists banned_at timestamptz;
-- migration_104.sql: the penalty actually in force, tracked separately
-- from "a report is waiting for review" (which hidden_from_new_students
-- alone used to stand for too) - null (none), 'trial_no_show'
-- (self-service, see the TRIAL NO-SHOW ESCALATION LADDER section), or
-- 'no_show'/'late' (an upheld regular report, until an admin clears it).
-- See handle_attendance_report_resolution for how the two combine.
alter table profiles add column if not exists penalty_hide_reason text
  check (penalty_hide_reason is null or penalty_hide_reason in ('no_show', 'late', 'trial_no_show'));
-- migration_112.sql: 3 upheld no-shows in 30 days - the admin is asked to
-- consider a ban
alter table profiles add column if not exists ban_suggested_at timestamptz;
-- migration_112.sql: a student account on hold (a chargeback) - no
-- bookings, no messages until the admin settles it
alter table profiles add column if not exists account_locked boolean not null default false;
alter table profiles add column if not exists account_locked_reason text;
alter table profiles add column if not exists account_locked_at timestamptz;

create table email_verifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  code text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  created_at timestamptz not null default now()
);

alter table email_verifications enable row level security;

-- send-verification-email's only legitimate way to check the resend
-- cooldown/daily cap and insert a new code (migration_78.sql) - does the
-- whole check-then-insert atomically under an advisory lock so two
-- concurrent resend requests for the same user can't both slip past the
-- 45-second cooldown. Deliberately not granted to anon/authenticated,
-- same reasoning as mark_email_verified() above.
create or replace function public.claim_verification_send(
  p_user_id uuid,
  p_code text,
  p_expires_at timestamptz
)
returns text  -- null on success (the row was inserted); 'cooldown' or 'daily_cap' if rejected
language plpgsql
security definer
set search_path = public
as $$
declare
  v_recent timestamptz;
  v_count int;
begin
  perform pg_advisory_xact_lock(hashtext(p_user_id::text));

  select created_at into v_recent
    from email_verifications
    where user_id = p_user_id
    order by created_at desc
    limit 1;

  if v_recent is not null and (now() - v_recent) < interval '45 seconds' then
    return 'cooldown';
  end if;

  select count(*) into v_count
    from email_verifications
    where user_id = p_user_id
      and created_at >= now() - interval '24 hours';

  if v_count >= 8 then
    return 'daily_cap';
  end if;

  insert into email_verifications (user_id, code, expires_at)
  values (p_user_id, p_code, p_expires_at);

  return null;
end;
$$;

revoke all on function public.claim_verification_send(uuid, text, timestamptz) from public, anon, authenticated;

-- === ROW LEVEL SECURITY ==========================================

alter table profiles enable row level security;
alter table bookings enable row level security;
alter table reviews enable row level security;

-- profiles: a user can read their own row. Public/other-party reads
-- (the marketplace, a conversation partner, an admin) go through
-- masked_profiles / profiles_select_admin_all instead (migration_67.sql
-- and migration_70.sql) - this used to also allow "status = 'approved'"
-- here, which let anyone with the (public) anon key read every column
-- of any approved teacher's raw row directly - not just the name
-- masked_profiles protects, but their real email, phone, and
-- certificate file - completely bypassing that view. migration_70.sql
-- closed the same hole for a conversation partner's raw row (see the
-- removed profiles_select_conversation_partner policy, further down).
create policy "profiles_select_own"
  on profiles for select
  using (auth.uid() = id);

-- profiles: a user can create only their own row
create policy "profiles_insert_own"
  on profiles for insert
  with check (auth.uid() = id);

-- admin check goes through a security-definer function rather than a
-- raw subquery on profiles - a policy on profiles that subqueries
-- profiles directly makes Postgres re-evaluate RLS recursively and
-- eventually fail (every profile read errors out with a 500), so the
-- admin check has to happen in a function that bypasses RLS instead.
create or replace function public.is_admin()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select coalesce((select is_admin from profiles where id = auth.uid()), false);
$$;

-- migration_116.sql: owners, a level above admins
-- same shape as public.is_admin(), for the same reason (a policy on
-- profiles can't subquery profiles directly)
create or replace function public.is_owner()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select coalesce((select is_owner from profiles where id = auth.uid()), false);
$$;

-- migration_30.sql: a teacher (and admins) also need to see lesson_credits
-- tied to them, to detect when a trial converted into a real package
-- purchase (armusTrialCountsAsEarned, bookings.js), so the trial's price
-- can count as real earnings instead of staying with ARMUS by default.
-- Declared here (rather than back with lesson_credits_select_own above)
-- because it needs public.is_admin(), just defined above. Applied to the
-- live database but never folded back into this file - a fresh install
-- from schema.sql alone left dashboard.html's own credits query
-- (`lesson_credits.select("*").eq("teacher_id", user.id)`) and admin.html's
-- (`lesson_credits.select("*")`) silently returning nothing for anyone
-- but the student, permanently breaking trial-conversion earnings and
-- the admin credits view.
create policy "lesson_credits_select_teacher" on lesson_credits
  for select
  using (auth.uid()::text = teacher_id);

create policy "lesson_credits_select_admin" on lesson_credits
  for select
  using (public.is_admin());

-- referrals: each side of a referral can see it, so can an admin
create policy "referrals_select_own"
  on referrals for select
  using (auth.uid() = referrer_id or auth.uid() = referred_id or public.is_admin());

-- referred_id being UNIQUE (above) is what actually stops referral
-- farming via repeated inserts - a given account can only ever be
-- someone's referred friend once, whichever referrer's link they used
-- first.
create policy "referrals_insert_self"
  on referrals for insert
  with check (auth.uid() = referred_id);

-- resolves a referral_code to the referrer's id without granting the
-- caller any broader read access to that profile's row (name, email,
-- etc stay invisible - register.html only ever gets the id back, just
-- enough to file the referrals insert above).
-- migration_124.sql: the code's real owner first (the code is derived
-- from the owner's id), then the oldest account - never an arbitrary row
create or replace function public.resolve_referral_code(code text)
returns uuid
language sql
security definer
stable
set search_path = public
as $$
  select id from profiles
  where referral_code = upper(code)
  order by (referral_code = upper(left(replace(id::text, '-', ''), 10))) desc, created_at
  limit 1;
$$;

grant execute on function public.resolve_referral_code(text) to anon, authenticated;

-- fires on every new booking; the first time a referred student's
-- booking is a REAL (non-trial) lesson, marks the referral "rewarded"
-- and grants the REFERRER a lesson_credit for that same teacher - reuses
-- the exact same same-teacher-credit semantics cancel-booking already
-- uses (see lesson_credits' own comment above). Requiring a real, paid
-- booking (not a free/cheap trial) before rewarding anyone is the
-- anti-fraud gate - a pending referral costs nothing to create, a real
-- booking costs the referred account real money.
create or replace function public.armus_reward_referral_on_first_real_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_referrer_id uuid;
begin
  if new.type = 'trial' then
    return new;
  end if;

  if exists (
    select 1 from bookings b
    where b.student_id = new.student_id
      and b.type <> 'trial'
      and b.id <> new.id
  ) then
    return new;
  end if;

  update referrals
  set status = 'rewarded', rewarded_at = now(), rewarded_booking_id = new.id
  where referred_id = new.student_id
    and status = 'pending'
  returning referrer_id into v_referrer_id;

  -- migration_110.sql: the reward records what it's worth, like every other credit
  if v_referrer_id is not null then
    insert into lesson_credits (student_id, teacher_id, teacher_name, source_booking_id, value, source)
    values (v_referrer_id, new.teacher_id, new.teacher_name, new.id, new.price, 'referral');
  end if;

  return new;
end;
$$;

create trigger armus_reward_referral
  after insert on bookings
  for each row execute procedure public.armus_reward_referral_on_first_real_booking();

-- profiles: a user can update their own row; an admin can update any row
-- (needed so admins can approve/reject teacher applications)
create policy "profiles_update_own_or_admin"
  on profiles for update
  using (auth.uid() = id or public.is_admin());

-- profiles: admins can see every application, not just approved ones
create policy "profiles_select_admin_all"
  on profiles for select
  using (public.is_admin());

-- once approved, a teacher can no longer write the "live" fields
-- directly - only pending_changes, which an admin must approve. Also
-- blocks a non-admin from ever writing is_admin, or moving status
-- anywhere but 'pending' (self-service apply/re-apply) themselves -
-- profiles_update_own_or_admin otherwise lets a user update any column
-- on their own row, which without this would let anyone grant
-- themselves admin access or self-approve a teacher application
-- (see migration_34.sql).
create or replace function public.enforce_teacher_profile_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_admin() then
    return new;
  end if;

  -- set by the attendance-report system (migration_41.sql) right before
  -- it writes hidden_from_new_students/hidden_until/is_banned on behalf
  -- of whichever student's report or admin's resolution triggered it -
  -- lets that one trusted, server-side write through without needing to
  -- be an admin itself
  if coalesce(current_setting('armus.attendance_system_update', true), '') = 'on' then
    return new;
  end if;

  -- set only by mark_email_verified() (migration_77.sql) - never by a
  -- plain client update
  if coalesce(current_setting('armus.email_verification_update', true), '') = 'on' then
    return new;
  end if;

  -- migration_81.sql: is_banned is the "account closed" state (10
  -- confirmed no-shows, migration_41.sql) - dashboard.html showed a
  -- closed-account banner over it, but the rest of the page (is_online,
  -- pending_changes, availability_dates) stayed fully writable, since
  -- nothing here actually stopped a banned teacher's own updates. A
  -- banned profile can only be written by an admin from here on.
  if old.is_banned then
    raise exception 'banned_lock: banned accounts cannot update their profile';
  end if;

  if new.is_admin is distinct from old.is_admin then
    raise exception 'admin_lock: is_admin can only be changed by an admin';
  end if;

  -- role is set once, at signup (handle_new_user, from the auth metadata
  -- armusSignUp passes in) and never written again by any legitimate app
  -- code path - apply-teacher.html only ever sets status/title/price/etc,
  -- never role. Without this lock, a plain student could self-promote to
  -- role = 'teacher' with a bare client update, which lets them pass
  -- conversations_insert_participant's role checks and fabricate a
  -- conversation naming any real student as the other party - masking
  -- as a fake teacher to talk to a student who'd normally never see
  -- them in the marketplace.
  if new.role is distinct from old.role then
    raise exception 'role_lock: role can only be changed by an admin';
  end if;

  -- set once at signup from auth.users.email (handle_new_user) and never
  -- legitimately written again (migration_77.sql) - an unlocked
  -- profiles.email let a teacher redirect their own booking/message
  -- notification emails (create-payment, send-message-notification, ...
  -- all read this column, not auth.users.email) to an inbox they don't
  -- own.
  if new.email is distinct from old.email then
    raise exception 'email_lock: email can only be changed by an admin';
  end if;

  -- only mark_email_verified() (service-role only, migration_77.sql) may
  -- flip this - a plain client setting it directly would skip
  -- verify-email-code's entire verification flow.
  if new.email_verified is distinct from old.email_verified then
    raise exception 'email_verified_lock: email_verified can only be set by the verification system';
  end if;

  if new.status is distinct from old.status and new.status is distinct from 'pending' then
    raise exception 'status_lock: only an admin can approve or reject an application';
  end if;

  if new.hidden_from_new_students is distinct from old.hidden_from_new_students
    or new.hidden_reason is distinct from old.hidden_reason
    or new.hidden_at is distinct from old.hidden_at
    or new.hidden_until is distinct from old.hidden_until
    or new.is_banned is distinct from old.is_banned
    or new.banned_at is distinct from old.banned_at
    or new.trial_noshow_count is distinct from old.trial_noshow_count
    or new.trial_hidden_tier is distinct from old.trial_hidden_tier
    or new.trial_unhide_eligible_at is distinct from old.trial_unhide_eligible_at
    or new.trial_unhide_requires_ack is distinct from old.trial_unhide_requires_ack
    or new.penalty_hide_reason is distinct from old.penalty_hide_reason
  then
    raise exception 'attendance_lock: these fields can only be changed by the attendance-report system or an admin';
  end if;

  -- migration_92.sql: subject_taught/languages moved here from the
  -- flatly-locked credential block below - same admin-approval gate as
  -- title/price/availability/bio, not an unrestricted write. They're
  -- self-declared marketing copy like bio/title, not a verified
  -- credential like the certificate/education fields below - they'd only
  -- ended up flatly locked because they came from the same
  -- application-form section as those, not from a deliberate decision
  -- that they could never be edited. Before this, an approved teacher had
  -- no way at all to fix a typo in their teaching languages or change
  -- subject short of asking support for a raw DB edit, and
  -- teachers.html's language filter depends on `languages` actually
  -- reflecting what a teacher teaches.
  if old.status = 'approved' and (
    new.title is distinct from old.title
    or new.price is distinct from old.price
    or new.availability is distinct from old.availability
    or new.bio is distinct from old.bio
    or new.weekly_availability is distinct from old.weekly_availability
    or new.subject_taught is distinct from old.subject_taught
    or new.languages is distinct from old.languages
  ) then
    raise exception 'profile_locked: approved profile fields can only change through pending_changes + admin approval';
  end if;

  -- migration_80.sql: the rest of apply-teacher.html's application fields
  -- were never locked here at all, unlike title/price/bio/availability/
  -- weekly_availability/subject_taught/languages just above -
  -- armusUpdateOwnProfile has no field allowlist (auth.js), so once
  -- approved a teacher could still rewrite their own certificate/
  -- education/video info with a bare client update, completely bypassing
  -- the pending_changes + admin review flow those other fields go
  -- through. That's the trust-critical, document-verified data
  -- admin.html's approval screen actually reviewed - a teacher could
  -- silently swap in a fake certificate_file_url or claim a different
  -- university after being approved on the strength of the real one, with
  -- no admin ever seeing the change. No UI writes any of these fields for
  -- an already-approved teacher (only apply-teacher.html does, and that
  -- always pairs them with status: 'pending', which the status_lock check
  -- above still allows), so flatly locking them (no pending_changes
  -- escape hatch, unlike the fields above) matches current behavior.
  if old.status = 'approved' and (
    new.country is distinct from old.country
    or new.phone is distinct from old.phone
    or new.age_confirmed is distinct from old.age_confirmed
    or new.photo_url is distinct from old.photo_url
    or new.has_certificate is distinct from old.has_certificate
    or new.certificate_name is distinct from old.certificate_name
    or new.certificate_years is distinct from old.certificate_years
    or new.certificate_file_url is distinct from old.certificate_file_url
    or new.certificate_file_name is distinct from old.certificate_file_name
    or new.has_education is distinct from old.has_education
    or new.university is distinct from old.university
    or new.degree_type is distinct from old.degree_type
    or new.graduation_year is distinct from old.graduation_year
    or new.specialization is distinct from old.specialization
    or new.video_url is distinct from old.video_url
  ) then
    raise exception 'application_locked: approved teachers cannot edit application details directly - contact support to update them';
  end if;

  -- pending_changes is itself just a jsonb blob a teacher writes to their
  -- own row, and admin.html's approval handler spreads its contents
  -- straight into the profile on approve (minus submitted_at) - without
  -- this check a non-admin could smuggle keys like is_admin or status into
  -- it that the review UI never renders, so an admin approving what looks
  -- like a harmless bio/price edit would silently apply them too
  if new.pending_changes is distinct from old.pending_changes and new.pending_changes is not null then
    if exists (
      select 1 from jsonb_object_keys(new.pending_changes) as k
      where k not in ('submitted_at', 'title', 'price', 'availability', 'bio', 'weekly_availability', 'subject_taught', 'languages')
    ) then
      raise exception 'pending_changes_lock: pending_changes may only contain submitted_at, title, price, availability, bio, weekly_availability, subject_taught, or languages';
    end if;
  end if;

  return new;
end;
$$;

create trigger profiles_lock_teacher_fields
  before update on profiles
  for each row execute procedure public.enforce_teacher_profile_lock();

-- migration_121.sql: admin.html approves/rejects a pending profile change
-- only while pending_changes->>submitted_at still matches what it loaded,
-- and no client ever wrote submitted_at - so the database stamps it on
-- every write of pending_changes. Named to fire after
-- profiles_lock_teacher_fields (before-triggers run in name order).
create or replace function public.stamp_pending_changes()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.pending_changes is not null
     and jsonb_typeof(new.pending_changes) = 'object'
     and new.pending_changes is distinct from old.pending_changes then
    new.pending_changes := new.pending_changes
      || jsonb_build_object('submitted_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  end if;
  return new;
end;
$$;

create trigger profiles_stamp_pending_changes
  before update on profiles
  for each row execute procedure public.stamp_pending_changes();

-- migration_116.sql: what only an owner may do. Only an owner gives or
-- removes admin rights, an admin can't change an owner's account, and
-- nobody makes an owner from the browser. A trigger of its own rather
-- than more branches in
-- enforce_teacher_profile_lock: that one lets every admin through at
-- its first line, and these rules are exactly the ones an admin must
-- not get past. auth.uid() is null in the SQL editor, where the people
-- who own the database work - nothing here applies there.
create or replace function public.enforce_owner_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return new;
  end if;

  if new.is_owner is distinct from old.is_owner then
    raise exception 'owner_lock: an owner can only be set in the database';
  end if;

  if public.is_owner() then
    return new;
  end if;

  if new.is_admin is distinct from old.is_admin then
    raise exception 'admin_lock: only an owner can give or remove admin rights';
  end if;

  -- an owner's own edits to their own row are covered by the usual
  -- profile rules; anyone else is an admin reaching into it
  if old.is_owner and auth.uid() <> old.id then
    raise exception 'owner_lock: an admin cannot change an owner''s account';
  end if;

  return new;
end;
$$;

create trigger profiles_enforce_owner_lock
  before update on profiles
  for each row execute procedure public.enforce_owner_lock();

-- migration_124.sql: the headers every trigger / cron call to an Edge
-- Function sends. The x-armus-trigger-secret proves the call comes from
-- this database (the functions compare it with their TRIGGER_SECRET). It
-- used to be written here as a literal - in a public repository - so it
-- now lives in Supabase Vault only; before running this file:
--   select vault.create_secret('<a new random value>', 'armus_trigger_secret');
-- and give the Edge Functions the same value as TRIGGER_SECRET. Only the
-- database itself (the security-definer triggers below, cron) calls this.
create or replace function public.armus_trigger_headers()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_secret text;
begin
  select decrypted_secret into v_secret
    from vault.decrypted_secrets
    where name = 'armus_trigger_secret'
    limit 1;
  return jsonb_build_object(
    'Content-Type', 'application/json',
    'x-armus-trigger-secret', coalesce(v_secret, '')
  );
end;
$$;

revoke all on function public.armus_trigger_headers() from public, anon, authenticated;

-- migration_63.sql: emails a teacher applicant when their status changes
-- to approved or rejected - covers both admin.html's single approve/
-- reject buttons and its bulk action (both are a plain profiles.update,
-- so a DB-level trigger catches both without duplicating this in two
-- client code paths). send-teacher-status-email is an Edge Function -
-- deploy it too, and turn its "Verify JWT" off, same as the other
-- trigger-fired functions. Depends on pg_net, enabled down in the LESSON
-- REMINDER EMAILS section - fine, a trigger body is only checked against
-- what actually exists when it *runs*, not when it's defined, and pg_net
-- exists long before any real approval/rejection happens.
create or replace function public.notify_teacher_status_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status in ('approved', 'rejected') then
    perform net.http_post(
      url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/send-teacher-status-email',
      headers := public.armus_trigger_headers(),
      body := jsonb_build_object('profile_id', new.id, 'status', new.status)
    );
  end if;
  return new;
end;
$$;

create trigger profiles_notify_teacher_status_change
  after update on profiles
  for each row
  when (old.status is distinct from new.status)
  execute procedure public.notify_teacher_status_change();

-- bookings: student or teacher involved in the booking can read it
create policy "bookings_select_participant"
  on bookings for select
  using (auth.uid() = student_id or auth.uid()::text = teacher_id);

-- bookings: admins can read every booking (for the admin panel)
create policy "bookings_select_admin_all"
  on bookings for select
  using (public.is_admin());

-- bookings: no client-facing insert policy - a booking is only ever
-- created by the payment-callback Edge Function (service role, after
-- confirming the charge with iyzico), never directly by a student. See
-- pending_payments above and migration_22.sql.

-- reviews: the raw row (with the reviewer's real, unmasked name) is
-- readable only by the reviewing student, the reviewed teacher, and
-- admins - everyone else reads the public masked_reviews view instead
-- (defined further down, migration_67.sql), which masks student_name
-- the same way masked_profiles masks a teacher's name. Review ROWS
-- themselves stay fully public either way (shown on public teacher
-- profiles) - only the name column's content changes.
create policy "reviews_select_own_or_admin"
  on reviews for select
  using (
    auth.uid() = student_id
    or auth.uid()::text = teacher_id
    or public.is_admin()
  );

-- reviews: a student can review only their own completed booking - same
-- day or earlier counts as "completed" (rather than strictly before
-- today), so a student can rate a lesson right after leaving the live
-- classroom (class.html) instead of waiting for the next calendar day.
-- Compares against "today" in the booking's own teacher_timezone
-- (migration_37.sql/migration_40.sql), not the database's session
-- timezone (UTC) - otherwise a lesson already past midnight in the
-- teacher's own zone could still read as "tomorrow" here and wrongly
-- block the review.
--
-- IMPORTANT: "b.teacher_id = reviews.teacher_id" is required (migration_44.sql)
-- - without it, this only ever verified the BOOKING belongs to the
-- reviewing student and has already happened, never that the teacher_id
-- being written down is who that booking was actually with. Any student
-- with even one real completed booking (with ANY teacher) could post a
-- review naming a completely different, uninvolved teacher - a fake
-- rating with zero real basis, visible on that teacher's public profile.
--
-- IMPORTANT: "b.status <> 'cancelled'" is required (migration_61.sql) -
-- without it, a student could book a lesson, cancel it (even with a full
-- credit refund, so at no real cost - cancel-booking), wait for that
-- lesson_date to pass, and still post a review for a lesson that never
-- happened - a free way to fake-boost a friend's rating or leave a
-- baseless bad review on a competitor, reachable straight from
-- my-lessons.html's normal "rate this lesson" prompt.
-- migration_83.sql: student_name was plain client-supplied text with
-- nothing tying it to the reviewer's real identity - a student could
-- submit a review under any name at all (someone else's real name
-- included), which masked_reviews then shows unmasked to the reviewed
-- teacher, and short_display_name(student_name) derives the public name
-- everyone else sees. Now pinned to the caller's own real profiles.name,
-- same integrity pattern as disputes_insert_own/attendance_reports_insert_own_student.
create policy "reviews_insert_own_student"
  on reviews for insert
  with check (
    auth.uid() = student_id
    and student_name = (select p.name from profiles p where p.id = auth.uid())
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.teacher_id = reviews.teacher_id
        and b.status <> 'cancelled'
        and b.lesson_date <= (now() at time zone b.teacher_timezone)::date
    )
  );

-- migration_94.sql: emails the reviewed teacher right after a review is
-- inserted - nothing told them one had arrived before this (only
-- send-review-reminder.ts existed, which emails the STUDENT asking them
-- to leave one). Same shape as messages_notify_new_message below.
create or replace function public.notify_teacher_review()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/send-review-notification',
    headers := public.armus_trigger_headers(),
    body := jsonb_build_object('review_id', new.id)
  );
  return new;
end;
$$;

create trigger reviews_notify_teacher
  after insert on reviews
  for each row execute procedure public.notify_teacher_review();

-- === MESSAGING ====================================================
-- Real-time chat between a student and a real (self-registered)
-- teacher. Demo teachers (teachers-data.js) have no real account, so
-- they're never a valid participant here.

create table conversations (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references profiles(id) on delete cascade,
  teacher_id uuid not null references profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (student_id, teacher_id)
);

create table messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  sender_id uuid not null references profiles(id) on delete cascade,
  body text not null default '',
  -- see profiles.photo_url's comment above - same attribute-breakout XSS
  -- risk (armusSafeUrl builds an <img>/<video> src straight from this),
  -- same fix.
  attachment_url text check (attachment_url is null or (attachment_url ~ '^https://' and attachment_url !~ '[\s"''<>`]')),
  -- 'file': a PDF (migration_138.sql)
  attachment_type text constraint messages_attachment_type_check check (attachment_type in ('image', 'video', 'audio', 'file')),
  -- vestigial: an earlier "Düzelt Beni" feature let a teacher attach a
  -- correction to a student's message this way; removed from the UI
  -- (see enforce_message_edit_rules below - only the sender can ever
  -- change a message's own body now), kept only so old rows still resolve
  corrected_of_id uuid references messages(id) on delete set null,
  -- migration_139.sql: the message this one answers ("Yanıtla"), in the
  -- same conversation, set when sending (enforce_message_reply below)
  reply_to_id uuid references messages(id) on delete set null,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  edited_at timestamptz,
  -- migration_132.sql: the sender deleted it - text and attachment are
  -- cleared ("Bu mesaj silindi"), a copy is in message_edit_history
  deleted_at timestamptz,
  constraint messages_body_or_attachment check (body <> '' or attachment_url is not null or deleted_at is not null)
);

-- migration_132.sql: a new message is never born deleted (that would let
-- an empty message through the check above)
create or replace function public.messages_not_deleted_on_insert()
returns trigger
language plpgsql
as $$
begin
  new.deleted_at := null;
  return new;
end;
$$;

create trigger messages_not_deleted_on_insert
  before insert on messages
  for each row execute procedure public.messages_not_deleted_on_insert();

alter table conversations enable row level security;
alter table messages enable row level security;

create policy "conversations_select_participant"
  on conversations for select
  using (auth.uid() = student_id or auth.uid() = teacher_id);

-- migration_88.sql: lets an admin browse conversations for dispute
-- investigation (admin.html's Mesajlar panel) - before this, only the
-- two participants themselves could see a conversation existed at all.
create policy "conversations_select_admin_all"
  on conversations for select
  using (public.is_admin());

-- "a student and a real teacher" (see this table's own header comment)
-- was never actually checked - only that the caller is one of the two
-- named parties. Any authenticated user could set teacher_id (or
-- student_id) to ANY other profile's id, real teacher or not, and the
-- fabricated conversation would show up as an unsolicited thread in
-- that other person's inbox (mesajlar.html), including student-to-
-- student.
-- migration_82.sql: role = 'teacher' alone was never enough - a
-- brand-new self-registered account (register.html?role=teacher,
-- status starts null, no application/admin review yet) or an
-- admin-rejected one (status = 'rejected') still passed this, and could
-- open an unsolicited conversation with any real student by id, same as
-- a banned one could. Only an approved, non-banned teacher should ever
-- be able to originate a new thread - except an admin, who legitimately
-- messages a still-pending applicant straight from the review screen
-- (admin.html's "Öğretmene Mesaj" button), so that path stays open.
--
-- migration_86.sql: that teacher eligibility check ran as a plain
-- `exists (select ... from profiles p where p.id = teacher_id ...)`
-- inside this WITH CHECK clause, which executes under the INSERTing
-- user's own row-level security - and profiles_select_own only ever lets
-- someone SELECT their *own* row. So for every ordinary student (the only
-- caller this policy is actually meant to let through), that subquery
-- could never see the teacher's row at all - filtered out before
-- role/status/is_banned were even checked - and the whole policy
-- evaluated to false unconditionally. No student could ever start a new
-- conversation with any teacher. Moved the lookup into a SECURITY
-- DEFINER function (same fix shape as public.is_admin() below) so it runs
-- with the function owner's full visibility instead of the calling
-- student's.
create or replace function public.is_messageable_teacher(target_teacher_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from profiles p
    where p.id = target_teacher_id
      and p.role = 'teacher'
      and (public.is_admin() or (p.status = 'approved' and coalesce(p.is_banned, false) = false))
  );
$$;

-- migration_90.sql: this policy constrained which TEACHER could
-- originate a conversation (is_messageable_teacher above) but placed no
-- constraint at all on WHICH student a teacher could name - any
-- approved teacher who knew (or guessed) a student's UUID could open an
-- unsolicited conversation in that student's inbox with zero prior
-- relationship. A student starting a new conversation with an eligible
-- teacher (the normal "message a teacher for the first time" flow this
-- whole policy exists for) still needs no prior relationship - only the
-- teacher-initiated branch now requires one.
create or replace function public.teacher_may_contact_student(target_student_id uuid, acting_teacher_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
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

-- declared here, before the first policy that calls it; blocked_students is
-- created further down, so the body isn't checked yet
set check_function_bodies = off;
create or replace function public.is_pair_blocked(p_teacher_id uuid, p_student_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (
    select 1 from blocked_students bs
    where bs.teacher_id = p_teacher_id and bs.student_id = p_student_id
  );
$$;

-- migration_101.sql: added the is_pair_blocked check - a blocked student
-- (or the teacher who blocked them) could otherwise still open a brand
-- new conversation with each other.
create policy "conversations_insert_participant"
  on conversations for insert
  with check (
    (auth.uid() = student_id or auth.uid() = teacher_id)
    and public.is_messageable_teacher(teacher_id)
    and not public.is_pair_blocked(teacher_id, student_id)
    and (
      (auth.uid() = student_id and exists (select 1 from profiles p where p.id = student_id and p.role = 'student'))
      or (auth.uid() = teacher_id and public.teacher_may_contact_student(student_id, teacher_id))
    )
  );

create policy "messages_select_participant"
  on messages for select
  using (
    exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
    )
  );

-- migration_88.sql: counterpart to conversations_select_admin_all above -
-- an admin investigating a complaint needs to read the actual messages,
-- not just know the conversation exists.
create policy "messages_select_admin_all"
  on messages for select
  using (public.is_admin());

-- rate-limited (migration_69.sql) - every insert fires a real Resend
-- email via the messages_notify_new_message trigger with no debounce
-- of its own (see send-message-notification's header comment), and
-- unlike every other email-triggering action in this schema
-- (create-payment: 30/hr, send-verification-email: 8/day + 45s
-- cooldown), sending a message had no cap at all - a scripted account
-- could loop this insert to flood a specific person's inbox or burn
-- through ARMUS's shared Resend quota. 120/hour is far above any real
-- conversation's pace.
--
-- migration_87.sql: that cap used to be a bare subquery counting
-- `messages` right here, inside a policy defined ON messages - Postgres
-- refuses to plan a policy that scans the very table it protects in the
-- same statement ("infinite recursion detected in policy for relation
-- messages"), so EVERY insert failed, for every sender, not just ones
-- over the limit. Moved the count into its own SECURITY DEFINER
-- function below - a function call isn't inlined into the policy the
-- way a bare subquery is, so this no longer reads as the table
-- referencing itself.
create or replace function public.messages_under_rate_limit()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select (
    select count(*) from messages m2
    where m2.sender_id = auth.uid()
      and m2.created_at > now() - interval '1 hour'
  ) < 120
$$;

create policy "messages_insert_own"
  on messages for insert
  with check (
    sender_id = auth.uid()
    and coalesce((select is_banned from profiles where id = auth.uid()), false) = false
    and coalesce((select account_locked from profiles where id = auth.uid()), false) = false
    and exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
        and not public.is_pair_blocked(c.teacher_id, c.student_id)
    )
    and public.messages_under_rate_limit()
  );

-- broad on purpose - the OTHER participant needs to update read_at to
-- mark a message read. What a participant can actually change on a row
-- they didn't send is narrowed by the trigger below (body edits only
-- ever allowed for the sender, and only briefly).
create policy "messages_update_participant"
  on messages for update
  using (
    exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
    )
  );

-- only the sender can edit a message's body, and only within 15 minutes
-- of sending it (migration_132.sql; any time for an admin) - RLS alone can't express "this column, this
-- condition, one specific role" cleanly, hence a trigger.
--
-- messages_update_participant is deliberately broad (both participants
-- need to update read_at), so without this trigger locking everything
-- else, either participant could rewrite ANY column on a message via a
-- direct API call - most seriously sender_id, letting a participant make
-- a message look like the OTHER person wrote it, with no time limit and
-- no trace. attachment_url/attachment_type had the same gap: unlike
-- body, they weren't held to the sender-only/2-minute rule at all.
--
-- migration_88.sql: an edit used to just overwrite body/attachment_url/
-- attachment_type in place - whatever it replaced was gone for good,
-- even to an admin looking into a complaint. message_edit_history keeps
-- what the message looked like right before each edit (one row per
-- edit, so editing the same message three times leaves three rows
-- behind it); messages.body etc. is still just the current text.
-- Admin-only: a participant doesn't need their own edit trail surfaced
-- back at them, only an admin investigating a dispute does.
create table message_edit_history (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references messages(id) on delete cascade,
  body text not null default '',
  attachment_url text,
  attachment_type text,
  edited_at timestamptz not null default now(),
  -- migration_132.sql: 'edit' = the version before an edit, 'delete' =
  -- what a deleted message said
  kind text not null default 'edit' constraint message_edit_history_kind_check check (kind in ('edit', 'delete'))
);

alter table message_edit_history enable row level security;

create policy "message_edit_history_select_admin"
  on message_edit_history for select
  using (public.is_admin());

-- security definer (migration_88.sql) so the insert into
-- message_edit_history above runs with this function's own privileges -
-- nobody but an admin should ever write into or read that table
-- directly, so there's deliberately no client-facing insert policy on
-- it for a participant to satisfy; this trigger is the only path in.
-- migration_132.sql: a deleted message never changes again, deleting is
-- the sender's alone and keeps a copy, and the edit window is 15 minutes
-- (any time for an admin's own messages).
create or replace function public.enforce_message_edit_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_is_admin boolean := coalesce((select p.is_admin from profiles p where p.id = auth.uid()), false);
begin

  if new.sender_id is distinct from old.sender_id
    or new.conversation_id is distinct from old.conversation_id
    or new.created_at is distinct from old.created_at
    or new.corrected_of_id is distinct from old.corrected_of_id
  then
    raise exception 'message_locked: sender_id, conversation_id, created_at, and corrected_of_id cannot be changed after sending';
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

    if not caller_is_admin and old.created_at < now() - interval '15 minutes' then
      raise exception 'message_edit_expired: messages can only be edited within 15 minutes of sending';
    end if;

    insert into message_edit_history (message_id, body, attachment_url, attachment_type, edited_at, kind)
    values (old.id, old.body, old.attachment_url, old.attachment_type, now(), 'edit');

    new.edited_at := now();
  end if;

  return new;
end;
$$;

create trigger messages_enforce_edit_rules
  before update on messages
  for each row execute procedure public.enforce_message_edit_rules();

-- === DELETE =============================================================
-- Returns 'deleted' (the "Bu mesaj silindi" placeholder stays),
-- 'removed' (an admin's message, gone for good) or 'not_found'.

create or replace function public.delete_message(p_message_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  m public.messages%rowtype;
  me uuid := auth.uid();
begin
  if me is null then
    raise exception 'not signed in';
  end if;

  select * into m from public.messages where id = p_message_id;
  if not found then
    return 'not_found';
  end if;

  if m.sender_id <> me then
    raise exception 'message_delete_denied: only the sender can delete a message';
  end if;

  if coalesce((select p.is_admin from public.profiles p where p.id = me), false) then
    delete from public.messages where id = m.id;
    delete from public.conversations c
    where c.id = m.conversation_id
      and not exists (select 1 from public.messages x where x.conversation_id = c.id);
    return 'removed';
  end if;

  if m.deleted_at is null then
    update public.messages set deleted_at = now() where id = m.id;
  end if;
  return 'deleted';
end;
$$;

revoke all on function public.delete_message(uuid) from public, anon;
grant execute on function public.delete_message(uuid) to authenticated;

alter publication supabase_realtime add table messages;

-- migration_139.sql: replies and emoji reactions ------------------------------

create or replace function public.enforce_message_reply()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    -- set when sending only; it may still become null (the answered
    -- message removed for good by an admin)
    if new.reply_to_id is distinct from old.reply_to_id and new.reply_to_id is not null then
      raise exception 'message_locked: reply_to_id cannot be changed after sending';
    end if;
    return new;
  end if;

  if new.reply_to_id is not null and not exists (
    select 1 from messages m
    where m.id = new.reply_to_id
      and m.conversation_id = new.conversation_id
  ) then
    raise exception 'reply_invalid: a reply must answer a message in the same conversation';
  end if;

  return new;
end;
$$;

drop trigger if exists messages_enforce_reply on public.messages;
create trigger messages_enforce_reply
  before insert or update of reply_to_id on public.messages
  for each row execute function public.enforce_message_reply();

-- --- 2. reactions -----------------------------------------------------------

create table if not exists public.message_reactions (
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  -- copied from the message by the trigger below, never taken from the
  -- app (the live updates are filtered by it)
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  emoji text not null check (emoji in ('👍', '❤️', '😂', '😮', '🙏', '👏', '🔥')),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id)
);

create index if not exists message_reactions_conversation_idx on public.message_reactions (conversation_id);

create or replace function public.message_reactions_fill()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- a reaction belongs to a message that's still there (not deleted)
  select m.conversation_id into new.conversation_id
  from messages m
  where m.id = new.message_id and m.deleted_at is null;

  if new.conversation_id is null then
    raise exception 'reaction_invalid: no such message';
  end if;

  if tg_op = 'UPDATE' and (new.message_id is distinct from old.message_id or new.user_id is distinct from old.user_id) then
    raise exception 'reaction_locked: only the emoji can change';
  end if;

  new.created_at := now();
  return new;
end;
$$;

drop trigger if exists message_reactions_fill on public.message_reactions;
create trigger message_reactions_fill
  before insert or update on public.message_reactions
  for each row execute function public.message_reactions_fill();

alter table public.message_reactions enable row level security;

drop policy if exists "message_reactions_select_participant" on public.message_reactions;
create policy "message_reactions_select_participant"
  on public.message_reactions for select
  using (
    public.is_admin()
    or exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
    )
  );

-- your own, in a conversation you're part of, not blocked, not banned
drop policy if exists "message_reactions_insert_own" on public.message_reactions;
create policy "message_reactions_insert_own"
  on public.message_reactions for insert
  with check (
    user_id = auth.uid()
    and coalesce((select is_banned from profiles where id = auth.uid()), false) = false
    and exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
        and not public.is_pair_blocked(c.teacher_id, c.student_id)
    )
  );

drop policy if exists "message_reactions_update_own" on public.message_reactions;
create policy "message_reactions_update_own"
  on public.message_reactions for update
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
        and not public.is_pair_blocked(c.teacher_id, c.student_id)
    )
  );

drop policy if exists "message_reactions_delete_own" on public.message_reactions;
create policy "message_reactions_delete_own"
  on public.message_reactions for delete
  using (user_id = auth.uid());

-- live in the open chat
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'message_reactions'
  ) then
    alter publication supabase_realtime add table public.message_reactions;
  end if;
end;
$$;


-- === MESSAGE REPORTS (migration_102.sql) ================================
-- A student or teacher reporting one of the OTHER party's messages as
-- harassment, spam, or something else - the slower "ARMUS looked into
-- it" channel, separate from the immediate self-service "Engelle"
-- (block) feature (migration_96.sql/migration_101.sql).

create table message_reports (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references messages(id) on delete cascade,
  -- denormalized off the message at report time, purely so the admin
  -- panel and openConversationDetail don't need an extra join/lookup -
  -- the insert policy below re-derives and cross-checks both against
  -- the real message row, so a client can't misattribute a report.
  conversation_id uuid not null references conversations(id) on delete cascade,
  reporter_id uuid not null references profiles(id) on delete cascade,
  reported_user_id uuid not null references profiles(id) on delete cascade,
  reason text not null check (reason in ('harassment', 'spam', 'other')),
  note text,
  status text not null default 'open' check (status in ('open', 'resolved')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  -- migration_122.sql: set null - an admin who closed a report can
  -- still delete their account
  resolved_by uuid references profiles(id) on delete set null,
  unique (message_id, reporter_id)
);

alter table message_reports enable row level security;

create policy "message_reports_select_own_or_admin"
  on message_reports for select
  using (auth.uid() = reporter_id or public.is_admin());

-- Every field here is either forced to the caller (reporter_id) or
-- cross-checked against the real message/conversation row - a client
-- can't report a message it isn't a participant of, attribute the
-- report to the wrong sender, or report its own message.
create policy "message_reports_insert_own"
  on message_reports for insert
  with check (
    reporter_id = auth.uid()
    and exists (
      select 1 from messages m
      join conversations c on c.id = m.conversation_id
      where m.id = message_id
        and c.id = conversation_id
        and m.sender_id = reported_user_id
        and m.sender_id <> auth.uid()
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
    )
  );

create policy "message_reports_update_admin"
  on message_reports for update
  using (public.is_admin())
  with check (public.is_admin());

-- migration_89.sql: armusGetConversations (messages.js) used to fetch
-- EVERY message in every one of a user's conversations, with no limit,
-- just to compute each conversation's preview (last message) and unread
-- count for the nav bell/conversation list - which runs on nearly every
-- page load. This computes both directly in the database per
-- conversation via a lateral join instead. security invoker (the
-- default) - relies on the normal conversations_select_participant/
-- messages_select_participant RLS policies plus its own explicit WHERE,
-- so a caller only ever sees their own conversations.
create index if not exists messages_conversation_id_created_at_idx
  on messages (conversation_id, created_at desc);

create or replace function public.conversation_previews()
returns table (
  conversation_id uuid,
  last_message_id uuid,
  last_message_body text,
  last_message_attachment_type text,
  last_message_sender_id uuid,
  last_message_created_at timestamptz,
  unread_count bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  select
    c.id as conversation_id,
    lm.id, lm.body, lm.attachment_type, lm.sender_id, lm.created_at,
    coalesce(uc.unread_count, 0)
  from conversations c
  left join lateral (
    select m.id, m.body, m.attachment_type, m.sender_id, m.created_at
    from messages m
    where m.conversation_id = c.id
    order by m.created_at desc
    limit 1
  ) lm on true
  left join lateral (
    select count(*) as unread_count
    from messages m2
    where m2.conversation_id = c.id
      and m2.sender_id <> auth.uid()
      and m2.read_at is null
      and m2.deleted_at is null
  ) uc on true
  where c.student_id = auth.uid() or c.teacher_id = auth.uid();
$$;

grant execute on function public.conversation_previews() to anon, authenticated;

-- migration_70.sql removed this policy. It used to let each side of a
-- conversation read the other's raw profiles row so a teacher's inbox
-- wouldn't fall back to a generic "Kullanıcı" label for a student who
-- has no "approved" status of their own. But RLS is row-level, not
-- column-level - "read the other's name/photo" actually granted every
-- column, including email, phone, and certificate_file_url, to anyone
-- who had ever messaged the row's owner. Any student could open a
-- conversation with any teacher (no booking required - see
-- messages_insert_own below) and then read that teacher's real email,
-- phone number and certificate file straight off the raw REST endpoint
-- or a postgres_changes subscription (profiles is in the
-- supabase_realtime publication), bypassing masked_profiles and the
-- enforce_no_contact_sharing trigger's whole purpose. masked_profiles
-- (below) already reproduces this exact "own side of a conversation"
-- predicate in its WHERE clause and only exposes the columns a partner
-- actually needs (masked name, photo, bio, etc, never email/phone/
-- certificate_file_url) - every call site already reads from it instead
-- of the raw table for a conversation partner, so this raw-table policy
-- was pure unused exposure once masked_profiles shipped.

-- blocks off-platform contact sharing (phone numbers, email addresses,
-- named outside messaging apps) in chat until the two of them actually
-- have a booking together - see migration_16.sql for the full reasoning.
-- A cancelled booking doesn't count (migration_36.sql) - otherwise
-- booking-then-cancelling would permanently unlock this for free.
-- migration_124.sql: it also runs on an edit (the 2-minute "Düzenle"
-- used to turn a sent "merhaba" into a phone number with no check), and
-- an attachment must be a file in this conversation's own
-- chat-attachments folder - a bare https:// let a direct API call send
-- https://wa.me/... as an "image" that opens on a tap.
create or replace function public.enforce_no_contact_sharing()
returns trigger
language plpgsql
as $$
declare
  already_booked boolean;
  v_attachment_prefix text;
begin

  -- an edit that leaves the text and the attachment as they were (or
  -- any other update that names those columns) is not checked again
  if tg_op = 'UPDATE'
     and new.body is not distinct from old.body
     and new.attachment_url is not distinct from old.attachment_url then
    return new;
  end if;

  -- an attachment is a file uploaded into this conversation's own folder
  -- of the chat-attachments bucket (armusUploadChatAttachment,
  -- messages.js) - never a link to somewhere else
  if new.attachment_url is not null then
    v_attachment_prefix := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/chat-attachments/'
      || new.conversation_id::text || '/';
    if left(new.attachment_url, length(v_attachment_prefix)) <> v_attachment_prefix
       or position('..' in new.attachment_url) > 0 then
      raise exception 'attachment_url_invalid: an attachment must be a file uploaded to this conversation';
    end if;
  end if;

  select exists (
    select 1
    from bookings b
    join conversations c on c.id = new.conversation_id
    where b.student_id = c.student_id
      and b.teacher_id = c.teacher_id::text
      and b.status = 'confirmed'
  ) into already_booked;

  if already_booked then
    return new;
  end if;

  if new.body ~* '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    or new.body ~ '(\d[ \-.()]{0,2}){7,}\d'
    or new.body ~* '(whatsapp|telegram|instagram|\minsta\M|snapchat|\mimo\M|viber|signal|numaram|numaray|numaras|telefonum|e-?posta|eposta|gmail|hotmail|outlook)'
  then
    raise exception 'contact_sharing_blocked: iletisim bilgisi paylasimi ve platform disi iletisim, resmi bir ders satin alana kadar yasaktir';
  end if;

  return new;
end;
$$;

create trigger messages_block_contact_sharing
  before insert or update of body, attachment_url on messages
  for each row execute procedure public.enforce_no_contact_sharing();

-- migration_62.sql: emails whichever participant did NOT send this
-- message (send-message-notification, an Edge Function - deploy it and
-- turn its "Verify JWT" off, same as payment-callback/send-lesson-reminder).
-- Demo teachers are never a real conversation participant (this table's
-- own header comment), so both conversations.student_id/teacher_id
-- always reference a real profile with a real email - no isUuid-style
-- guard needed here. Depends on the pg_net extension, enabled down in
-- the LESSON REMINDER EMAILS section below - fine, since a trigger body
-- is only checked against what actually exists when it *runs*, not when
-- it's defined, and pg_net exists long before any real message is sent.
create or replace function public.notify_new_message()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/send-message-notification',
    headers := public.armus_trigger_headers(),
    body := jsonb_build_object('message_id', new.id)
  );
  -- migration_98.sql: a second, independent notification for the same
  -- message - a real Web Push to whichever device(s) the recipient has
  -- subscribed from (push_subscriptions), on top of the email above.
  perform net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/send-push-notification',
    headers := public.armus_trigger_headers(),
    body := jsonb_build_object('type', 'message_new', 'message_id', new.id)
  );
  return new;
end;
$$;

create trigger messages_notify_new_message
  after insert on messages
  for each row execute procedure public.notify_new_message();

-- === ADMIN PANEL EXTRAS ==========================================
-- An admin activity log and homepage testimonials managed from the
-- admin panel. Booking cancellation from the admin panel used to be a
-- direct client-side delete here (bookings_delete_admin) - now that
-- cancelling can mean an iyzico refund, it goes through the
-- cancel-booking Edge Function (service role) instead, so that policy
-- was dropped (see migration_24.sql).

-- The admin log (migration_7.sql, extended by migration_115.sql): one
-- row for each thing an admin does in the panel, and one ('panel_enter')
-- each time an admin comes into it. Only an owner can read it
-- (migration_116.sql). Rows can't be changed or deleted from the
-- browser - there is deliberately no update/delete policy.
-- admin_id is SET NULL, not CASCADE: deleting an admin's account must
-- not delete what they did; admin_name stays on the row.
create table admin_actions (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid references profiles(id) on delete set null,
  admin_name text not null,
  action text not null,
  target_type text not null,
  target_id text not null,
  target_label text,
  -- a short free-text detail for the action (e.g. the month and amount
  -- of an ad spend entry)
  details text,
  -- where the request came from - set by admin_actions_stamp below
  ip text,
  user_agent text,
  created_at timestamptz not null default now()
);

create index admin_actions_created_at_idx on admin_actions (created_at desc);

alter table admin_actions enable row level security;

-- migration_116.sql: the log is the owners' to read. Admins write their
-- own rows to it (below) but can't see it.
create policy "admin_actions_select_owner"
  on admin_actions for select
  using (public.is_owner());

create policy "admin_actions_insert_admin"
  on admin_actions for insert
  with check (public.is_admin() and admin_id = auth.uid());

-- One header of the API request this statement came in on (PostgREST
-- puts them in request.headers). Null outside a request, e.g. in the SQL
-- editor. Not callable from the browser - only the functions below use it.
create or replace function public.armus_request_header(p_name text)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_headers text := current_setting('request.headers', true);
begin
  if v_headers is null or v_headers = '' then
    return null;
  end if;
  return nullif(left(trim(v_headers::json ->> p_name), 400), '');
exception when others then
  return null;
end;
$$;

revoke all on function public.armus_request_header(text) from public, anon, authenticated;

-- The caller's IP address. cf-connecting-ip and x-real-ip are set by the
-- proxies in front of the API; x-forwarded-for is the fallback, and only
-- its first entry is the client.
create or replace function public.armus_request_ip()
returns text
language sql
stable
set search_path = public
as $$
  select nullif(trim(split_part(coalesce(
    public.armus_request_header('cf-connecting-ip'),
    public.armus_request_header('x-real-ip'),
    public.armus_request_header('x-forwarded-for')
  ), ',', 1)), '');
$$;

revoke all on function public.armus_request_ip() from public, anon, authenticated;

-- Who, when and from where are the server's to say, not the browser's
create or replace function public.admin_actions_stamp()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.admin_id := auth.uid();
  -- outside a signed-in request (the SQL editor) the given name stands
  new.admin_name := coalesce((select name from profiles where id = auth.uid()), nullif(new.admin_name, ''), 'Supabase');
  new.created_at := now();
  new.ip := public.armus_request_ip();
  new.user_agent := public.armus_request_header('user-agent');
  new.details := left(new.details, 500);
  return new;
end;
$$;

create trigger admin_actions_stamp
  before insert on admin_actions
  for each row execute procedure public.admin_actions_stamp();

-- An admin came into the panel. Called by admin.html each time the
-- panel is opened; coming back within 30 minutes from the same device is
-- the same sitting, not a new entry. Does nothing for a non-admin.
create or replace function public.admin_log_visit()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ip text := public.armus_request_ip();
  v_agent text := public.armus_request_header('user-agent');
begin
  if not public.is_admin() then
    return;
  end if;

  if exists (
    select 1 from admin_actions
    where admin_id = auth.uid()
      and action = 'panel_enter'
      and created_at > now() - interval '30 minutes'
      and ip is not distinct from v_ip
      and user_agent is not distinct from v_agent
  ) then
    return;
  end if;

  insert into admin_actions (admin_id, admin_name, action, target_type, target_id)
  values (auth.uid(), '', 'panel_enter', 'panel', 'admin');
end;
$$;

revoke all on function public.admin_log_visit() from public, anon;
grant execute on function public.admin_log_visit() to authenticated;

-- Admin rights or owner status given or taken away, whoever does it
-- and wherever from (migration_115.sql, migration_116.sql). An AFTER
-- trigger with its own error handling: the log can never be the reason
-- the change itself fails.
create or replace function public.log_admin_rights_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    if new.is_admin is distinct from old.is_admin then
      insert into admin_actions (admin_id, admin_name, action, target_type, target_id, target_label)
      values (
        auth.uid(), 'Supabase',
        case when new.is_admin then 'admin_grant' else 'admin_revoke' end,
        'profile', new.id::text, new.name
      );
    end if;
    if new.is_owner is distinct from old.is_owner then
      insert into admin_actions (admin_id, admin_name, action, target_type, target_id, target_label)
      values (
        auth.uid(), 'Supabase',
        case when new.is_owner then 'owner_grant' else 'owner_revoke' end,
        'profile', new.id::text, new.name
      );
    end if;
  exception when others then
    null;
  end;
  return new;
end;
$$;

create trigger profiles_log_admin_rights
  after update on profiles
  for each row
  when (old.is_admin is distinct from new.is_admin or old.is_owner is distinct from new.is_owner)
  execute procedure public.log_admin_rights_change();

-- === CLIENT ERROR LOG =================================================
-- migration_72.sql: a lightweight, self-hosted stand-in for real error
-- monitoring (no source maps, no alerting - just "is this recurring,
-- discoverable instead of silent"). Captured by a small block at the
-- bottom of i18n.js (loaded on every page already), read in admin.html's
-- "Hata Günlüğü" panel.

create table client_errors (
  id uuid primary key default gen_random_uuid(),
  message text not null check (char_length(message) <= 2000),
  stack text check (stack is null or char_length(stack) <= 8000),
  page_url text,
  user_agent text,
  -- nullable - most JS errors happen to anonymous/logged-out visitors
  -- too, and the insert policy below lets a report go in with no user_id
  -- at all (anon can't set auth.uid()), never with someone ELSE's id
  user_id uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table client_errors enable row level security;

-- rate-limited by content, not just checked for a spoofed user_id
-- (migration_76.sql) - an anonymous caller could otherwise flood this
-- table with unlimited rows via a direct REST call, no login needed.
-- The count has to run as a security-definer function: a plain
-- subquery in the policy would be blocked by client_errors_select_admin
-- below and always see zero rows for a non-admin caller, never
-- actually throttling anyone.
create or replace function public.client_errors_recent_count(p_message text, p_page_url text)
returns integer
language sql
security definer
stable
set search_path = public
as $$
  select count(*)::int from client_errors
  where message = p_message
    and page_url is not distinct from p_page_url
    and created_at > now() - interval '10 minutes'
$$;

grant execute on function public.client_errors_recent_count(text, text) to anon, authenticated;

create policy "client_errors_insert_anyone"
  on client_errors for insert
  with check (
    (user_id is null or user_id = auth.uid())
    and public.client_errors_recent_count(message, page_url) < 20
  );

create policy "client_errors_select_admin"
  on client_errors for select
  using (public.is_admin());

create index client_errors_created_at_idx on client_errors (created_at desc);

-- migration_73.sql: log + IP rate-limit backing for the "site-chat"
-- Edge Function (floating chat bubble, added to i18n.js). Only the
-- Edge Function's service-role client ever writes here - no
-- anon/authenticated insert policy on purpose.

create table site_chat_logs (
  id uuid primary key default gen_random_uuid(),
  session_id text,
  message text not null check (char_length(message) <= 2000),
  reply text check (reply is null or char_length(reply) <= 4000),
  ip_address text,
  user_id uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table site_chat_logs enable row level security;

create policy "site_chat_logs_select_admin"
  on site_chat_logs for select
  using (public.is_admin());

create index site_chat_logs_created_at_idx on site_chat_logs (created_at desc);
create index site_chat_logs_ip_idx on site_chat_logs (ip_address, created_at desc);

create table testimonials (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  location text,
  quote text not null,
  rating smallint not null default 5 check (rating between 1 and 5),
  display_order int not null default 0,
  is_published boolean not null default true,
  created_at timestamptz not null default now()
);

alter table testimonials enable row level security;

-- anyone (including logged-out visitors on the homepage) can read
-- published testimonials; an admin can also read unpublished ones
create policy "testimonials_select_published_or_admin"
  on testimonials for select
  using (is_published or public.is_admin());

create policy "testimonials_write_admin"
  on testimonials for all
  using (public.is_admin())
  with check (public.is_admin());

-- === LIVE PULSE FEED =============================================
-- Lets the admin panel subscribe to new bookings/signups/reviews in
-- real time (same Realtime feature already used for chat messages).

alter publication supabase_realtime add table bookings;
alter publication supabase_realtime add table profiles;
alter publication supabase_realtime add table reviews;

-- === SITE-WIDE ANNOUNCEMENT BANNER ===============================

create table site_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

alter table site_settings enable row level security;

-- readable by everyone, including logged-out visitors, so the banner
-- can show on public pages
create policy "site_settings_select_all"
  on site_settings for select
  using (true);

create policy "site_settings_write_admin"
  on site_settings for all
  using (public.is_admin())
  with check (public.is_admin());

-- === NEWSLETTER SIGNUP (migration_31.sql) =========================
-- Homepage footer form (index.html). Public, unauthenticated
-- insert-only - anyone can add their email, but nobody but an admin can
-- read the list back (no scraping other visitors' emails through the
-- anon key). Applied to the live database but never folded back into
-- this file - a fresh install from schema.sql alone left index.html's
-- own insert into this table failing outright (relation does not exist).

create table newsletter_subscribers (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  created_at timestamptz not null default now()
);

alter table newsletter_subscribers enable row level security;

create policy "newsletter_subscribers_insert_anyone" on newsletter_subscribers
  for insert
  with check (true);

create policy "newsletter_subscribers_select_admin" on newsletter_subscribers
  for select
  using (public.is_admin());

-- === CONTACT FORM (migration_33.sql) ==============================
-- iletisim.html submissions - a durable backup record of what was sent,
-- in case the outbound email (send-contact-email Edge Function) ever
-- fails, mirroring newsletter_subscribers above. Same schema-drift gap:
-- applied to the live database but never folded back into this file -
-- send-contact-email's own insert into this table would fail outright
-- on a fresh install.

create table contact_messages (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  message text not null,
  ip_address text,
  created_at timestamptz not null default now()
);

alter table contact_messages enable row level security;

create policy "contact_messages_insert_anyone" on contact_messages
  for insert
  with check (true);

create policy "contact_messages_select_admin" on contact_messages
  for select
  using (public.is_admin());

-- === DISPUTE / ISSUE REPORTS ======================================
-- A student or teacher can report a problem with a specific booking;
-- an admin triages and resolves it from the admin panel.

create table disputes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid references bookings(id) on delete set null,
  reporter_id uuid not null references profiles(id) on delete cascade,
  reporter_name text not null,
  reporter_role text not null check (reporter_role in ('student', 'teacher')),
  other_party_name text,
  subject text not null,
  description text not null,
  status text not null default 'open' check (status in ('open', 'in_progress', 'resolved')),
  admin_notes text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  -- caps a booking to one dispute per reporter (migration_79.sql) -
  -- nulls (a "general" dispute with no booking_id) are never treated as
  -- equal, so this only stops flooding the SAME booking with duplicate
  -- reports from the SAME reporter.
  unique (booking_id, reporter_id)
);

alter table disputes enable row level security;

create policy "disputes_select_own_or_admin"
  on disputes for select
  using (auth.uid() = reporter_id or public.is_admin());

-- a reporter can only attach a booking_id that's actually theirs (as
-- student or teacher) - a general dispute with no booking_id at all is
-- still allowed (migration_40.sql). When a booking IS attached,
-- reporter_role/other_party_name are also cross-checked against that
-- booking's real participants - same integrity pattern as
-- reviews_insert_own_student/attendance_reports_insert_own_student.
-- Without this, a caller could attach a real booking_id (passing the
-- ownership check above) while claiming an arbitrary reporter_role or
-- naming an arbitrary, unrelated person as other_party_name - both are
-- plain client-supplied text with nothing else tying them to reality,
-- and disputes are read by admins reviewing real complaints. The one
-- real call site (my-lessons.html) always sets these to match the
-- actual booking already, so this only closes a direct-API bypass.
create policy "disputes_insert_own"
  on disputes for insert
  with check (
    auth.uid() = reporter_id
    and (
      booking_id is null
      or exists (
        select 1 from bookings b
        where b.id = booking_id
          and (
            (b.student_id = auth.uid() and reporter_role = 'student' and other_party_name = b.teacher_name)
            or (b.teacher_id = auth.uid()::text and reporter_role = 'teacher' and other_party_name = b.student_name)
          )
      )
    )
  );

create policy "disputes_update_admin"
  on disputes for update
  using (public.is_admin())
  with check (public.is_admin());

-- === ATTENDANCE REPORTS (migration_41.sql) ==========================
-- A student reports a no-show or a late start for one of their own
-- bookings (class.html). That immediately hides the teacher from NEW
-- students' search (existing students who've booked with them before
-- still see them) - see handle_new_attendance_report below. The teacher
-- can submit one explanation while it's still open (dashboard.html); an
-- admin then marks it "dismissed" (false alarm, unhides) or "upheld"
-- (stays hidden, counts toward the escalating thresholds in
-- handle_attendance_report_resolution: 10 upheld no-shows lifetime ->
-- permanent ban, 3 upheld no-shows within 30 days -> hidden from
-- EVERYONE for 14 days, more than 5% of a calendar month's lessons
-- upheld as late -> hidden from EVERYONE for 30 days). Only upheld
-- reports ever count toward a threshold - an open, explained, or
-- dismissed one never does.

create table attendance_reports (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references bookings(id) on delete cascade,
  teacher_id text not null,
  student_id uuid not null references profiles(id) on delete cascade,
  -- migration_112.sql: 'technical' - a technical problem, on tech_side's
  -- side, with minutes_held minutes of the lesson held
  type text not null check (type in ('no_show', 'late', 'technical')),
  late_minutes integer check (late_minutes is null or late_minutes between 1 and 180),
  tech_side text,
  minutes_held integer check (minutes_held is null or minutes_held between 0 and 50),
  -- migration_112.sql: the admin dismissed it as made up (strikes:
  -- handle_attendance_report_resolution)
  false_report boolean not null default false,
  student_note text,
  status text not null default 'open' check (status in ('open', 'explained', 'upheld', 'dismissed')),
  teacher_explanation text,
  created_at timestamptz not null default now(),
  explained_at timestamptz,
  resolved_at timestamptz,
  -- delete-account (service role, via supabase.auth.admin.deleteUser)
  -- assumes every table referencing profiles(id) cascades, needing no
  -- manual cleanup - true everywhere else, but this column had no ON
  -- DELETE clause at all (defaults to NO ACTION), so any admin who had
  -- ever resolved even one attendance report could never delete their
  -- own account - the delete would hit this foreign key and fail every
  -- time, with no way to clear the blocker from inside the app. set
  -- null instead, matching disputes.booking_id/lesson_credits.source_booking_id's
  -- same "keep the record, drop the now-dangling reference" pattern -
  -- the report and its resolution stay intact, only the "which admin"
  -- attribution is lost.
  resolved_by uuid references profiles(id) on delete set null,
  constraint attendance_reports_tech_side_check
    check ((type = 'technical') = (tech_side is not null) and (tech_side is null or tech_side in ('teacher', 'student')))
);

alter table attendance_reports enable row level security;

create policy "attendance_reports_select_participant_or_admin"
  on attendance_reports for select
  using (auth.uid() = student_id or auth.uid()::text = teacher_id or public.is_admin());

-- a student can only report their OWN real booking, and only against the
-- teacher that booking is actually with - same integrity pattern as
-- reviews_insert_own_student / disputes_insert_own above. Also requires
-- the booking to still be confirmed (not cancelled) and its lesson to
-- have actually started already (migration_42.sql) - without this, a
-- report against a lesson scheduled days in the future, or one already
-- cancelled, would still immediately hide the teacher.
--
-- IMPORTANT: "b.teacher_id = attendance_reports.teacher_id" must stay
-- explicitly qualified like this - a bare "teacher_id" here resolves to
-- the innermost "bookings b" row it's already next to (b.teacher_id),
-- making the comparison a tautology that never actually checks the new
-- row's own teacher_id at all (migration_42.sql fixed exactly this).
--
-- The 10-minute no-show grace period (class.html's noShowReportReady -
-- "a student who reports within seconds of joining, the teacher might
-- just be a minute behind, can't instantly hide someone over nothing")
-- was only ever enforced by disabling the button client-side - a direct
-- API call could file a no_show report the literal instant the lesson's
-- scheduled start passed, with zero grace period, doing exactly what
-- that comment says it shouldn't. "late" intentionally has no such gate
-- (any time after the scheduled start, it already is late) - only
-- no_show needs the extra 10 minutes here.
-- migration_112.sql: and only until 24 hours after the lesson ends; a
-- report always arrives "open" (an admin decides the rest).
-- migration_140.sql: the grace is a fifth of the lesson - 10 minutes of
-- a 50-minute lesson, 5 of a 25-minute trial.
create policy "attendance_reports_insert_own_student"
  on attendance_reports for insert
  with check (
    auth.uid() = student_id
    and status = 'open'
    and not false_report
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.status = 'confirmed'
        and b.teacher_id = attendance_reports.teacher_id
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            <= now() - (case when attendance_reports.type = 'no_show' then make_interval(mins => b.duration_minutes / 5) else interval '0' end)
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes) + interval '24 hours' >= now()
    )
  );

-- the reported teacher can submit ONE explanation while it's still open;
-- an admin can do anything (resolve it upheld/dismissed). Column-level
-- restriction (a teacher can only set teacher_explanation + move
-- open -> explained, nothing else) is enforced by the trigger below,
-- same shape as enforce_teacher_profile_lock.
create policy "attendance_reports_update_participant_or_admin"
  on attendance_reports for update
  using (auth.uid()::text = teacher_id or public.is_admin())
  with check (auth.uid()::text = teacher_id or public.is_admin());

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
  new.explained_at := now();
  return new;
end;
$$;

create trigger attendance_reports_before_update
  before update on attendance_reports
  for each row execute procedure public.enforce_attendance_report_update();

-- runs as the reporting STUDENT's own request, so it sets a session-local
-- flag enforce_teacher_profile_lock checks to let this one specific,
-- trusted write through without needing to be an admin.
--
-- migration_104.sql: hidden_reason keeps showing the standing penalty if
-- one is already in force - it used to be overwritten with the new
-- report's type every time, which erased 'trial_no_show' and left a
-- teacher mid-way through the trial ladder unable to ever clear their
-- own hide again, even after this new report was dismissed.
create or replace function public.handle_new_attendance_report()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- migration_112.sql: only "the teacher never came" hides them while
  -- it's reviewed - a late start is a warning, a technical problem isn't
  -- misconduct
  if new.type <> 'no_show' then
    return new;
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  update profiles
  set hidden_from_new_students = true,
      hidden_reason = coalesce(penalty_hide_reason, new.type),
      hidden_at = now()
  where id::text = new.teacher_id
    and coalesce(is_banned, false) = false;

  return new;
end;
$$;

create trigger attendance_reports_after_insert
  after insert on attendance_reports
  for each row execute procedure public.handle_new_attendance_report();

-- migration_110.sql: giving a cancelled lesson back.
-- One rule for every refund-eligible cancellation (cancel-booking, an
-- upheld teacher no-show, a ban). The caller has already cancelled the
-- booking. Returns true when something went back to the student.
--   - card top-up on a credit (pending_payments.credit_id): that credit
--     comes back worth the whole lesson (its value + the card part),
--     tied to this lesson's teacher
--   - card-paid: a new credit with this teacher, worth what was paid
--   - credit-paid: that same credit back, unchanged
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
  select id, student_id, teacher_id, teacher_name, price into b from bookings where id = p_booking_id;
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
        -- migration_112.sql: at least 30 days left once it's back
        expires_at = greatest(coalesce(expires_at, now()), now() + interval '30 days')
    where id = p.credit_id and used_booking_id = b.id and status = 'used';
    done := found;
  elsif p.id is not null then
    if not exists (
      select 1 from lesson_credits
      where source_booking_id = b.id and student_id = b.student_id and source = 'refund'
    ) then
      insert into lesson_credits (student_id, teacher_id, teacher_name, source_booking_id, value, source, pending_payment_id)
      values (b.student_id, b.teacher_id, b.teacher_name, b.id, p.price, 'refund', p.id);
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

-- migration_106.sql: cancels one no-show lesson and returns it to the
-- student (refund_booking_to_credit above). Returns true only when THIS
-- call did it (the booking was still confirmed), so the caller knows
-- whether to email. Never callable by a client: it would let anyone
-- "refund" any booking they could name.
create or replace function public.refund_teacher_no_show_lesson(p_booking_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update bookings
  set status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin', teacher_no_show = true
  where id = p_booking_id and status = 'confirmed';

  if not found then
    return false;
  end if;

  perform public.refund_booking_to_credit(p_booking_id);
  return true;
end;
$$;

revoke all on function public.refund_teacher_no_show_lesson(uuid) from public, anon, authenticated;

-- migration_106.sql: emails the students (notify-lessons-cancelled caps
-- one call at 500 ids)
create or replace function public.notify_teacher_no_show_refunds(p_booking_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer := coalesce(array_length(p_booking_ids, 1), 0);
  i integer := 1;
begin
  while i <= n loop
    perform net.http_post(
      url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/notify-lessons-cancelled',
      headers := public.armus_trigger_headers(),
      body := jsonb_build_object('booking_ids', to_jsonb(p_booking_ids[i:i + 499]), 'reason', 'teacher_no_show')
    );
    i := i + 500;
  end loop;
end;
$$;

revoke all on function public.notify_teacher_no_show_refunds(uuid[]) from public, anon, authenticated;

-- escalates (or clears) once an admin resolves a report. The "late"
-- branch measures "this calendar month" in the reported teacher's own
-- timezone (migration_42.sql), not the database's session timezone, and
-- only counts lessons that have actually started already as the
-- denominator - otherwise lessons still scheduled later in the month
-- would dilute the late percentage and make the threshold harder to
-- reach than intended.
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

      if month_lesson_count > 0 and (month_late_count::numeric / month_lesson_count) > 0.05 then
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

  return new;
end;
$$;

create trigger attendance_reports_after_update
  after update on attendance_reports
  for each row execute procedure public.handle_attendance_report_resolution();

-- lets the admin panel's live pulse feed show a new attendance report
-- the moment it comes in, same as bookings/profiles/reviews above
alter publication supabase_realtime add table attendance_reports;

-- === TEACHER DASHBOARD EXTRAS =====================================
-- is_online and income_goal are deliberately NOT in the list of fields
-- the profiles_lock_teacher_fields trigger blocks, so a teacher can
-- update them directly (armusUpdateOwnProfile) without going through
-- admin-approved pending_changes - they're personal/live-status fields,
-- not public marketplace listing content.

alter table profiles add column is_online boolean not null default false;
alter table profiles add column income_goal numeric;

-- migration_85.sql: automatic presence in place of the is_online toggle
-- (left in place, unused) - a logged-in teacher's site (auth.js
-- armusMaybeRefreshPresence) and app ((tabs)/_layout.tsx) refresh it every
-- couple of minutes, and a student sees the teacher as online for 5
-- minutes after it (masked_profiles carries it, below).
alter table profiles add column if not exists last_active_at timestamptz;

-- a teacher's private notes about a specific student - never shown to
-- the student or anyone else
create table teacher_notes (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references profiles(id) on delete cascade,
  student_id uuid not null references profiles(id) on delete cascade,
  note text not null default '',
  updated_at timestamptz not null default now(),
  unique (teacher_id, student_id)
);

alter table teacher_notes enable row level security;

create policy "teacher_notes_select_own"
  on teacher_notes for select
  using (auth.uid() = teacher_id);

create policy "teacher_notes_write_own"
  on teacher_notes for all
  using (auth.uid() = teacher_id)
  with check (auth.uid() = teacher_id);

-- === TEACHER APPLICATION UPLOADS (STORAGE) ========================
-- apply-teacher.html uploads the profile photo, certificate, and intro
-- video here instead of base64-encoding them into a profiles column -
-- that hit Supabase's request size limit for anything but tiny files.
-- Reads are open because the bucket is public (the photo/video are
-- shown on public teacher profile pages anyway); writes just require
-- being logged in (a per-uploader-folder path check was tried first but
-- rejected valid uploads in practice, so this settles for "any
-- authenticated ARMUS account" rather than debugging that blind).

-- allowed_mime_types/file_size_limit are enforced by Supabase Storage
-- itself (not RLS) - without this, the "any authenticated account" write
-- policies below let anyone upload ANY file type here, including .html
-- or .svg with embedded <script>, which this public bucket would then
-- serve back with that same content-type at its own public URL (a
-- classic unrestricted-file-upload hole: hosting arbitrary
-- executable/phishing content on ARMUS's own trusted upload flow).
-- Matches what this field is actually for: photo/certificate/video.
insert into storage.buckets (id, name, public, allowed_mime_types, file_size_limit)
values (
  'teacher-uploads', 'teacher-uploads', true,
  array['image/png', 'image/jpeg', 'application/pdf', 'video/mp4', 'video/webm', 'video/quicktime'],
  26214400 -- 25MB
)
on conflict (id) do update set
  allowed_mime_types = excluded.allowed_mime_types,
  file_size_limit = excluded.file_size_limit;

-- scoped to the caller's own "<uid>/..." folder (migration_74.sql) -
-- checking bucket_id alone let any authenticated account upload to ANY
-- path in this bucket, not just their own prefix that
-- apply-teacher.html's uploadToStorage() always uses - the object's
-- `owner` column is set to the caller regardless of path chosen, so it
-- never actually protected the path itself.
create policy "teacher_uploads_insert_authenticated"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'teacher-uploads'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- update/delete used to have NO ownership check at all - any
-- authenticated account (any student, any other teacher) could
-- overwrite or delete ANY file in this public bucket, not just their
-- own. Since teacher-uploads is public and every photo/certificate/video
-- URL is embedded directly in that teacher's own public profile page
-- (teacher.html), the exact path to target was never a secret - anyone
-- who viewed a teacher's page could vandalize or delete their photo,
-- certificate, or intro video. uploadToStorage (apply-teacher.html)
-- always writes to a fresh, timestamped path per upload and the app
-- never calls storage.remove() itself, so restricting these to the
-- actual owner doesn't affect any real flow - it only closes the hole.
create policy "teacher_uploads_update_authenticated"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'teacher-uploads' and auth.uid() = owner)
  with check (bucket_id = 'teacher-uploads' and auth.uid() = owner);

create policy "teacher_uploads_delete_authenticated"
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'teacher-uploads' and auth.uid() = owner);

-- uploads use { upsert: true }, which needs storage to check whether the
-- object already exists first - that existence check runs as the
-- authenticated user and needs its own SELECT policy. Scoped to the
-- owner (or an admin) rather than any authenticated user
-- (migration_68.sql) - "bucket_id = 'teacher-uploads'" alone let ANY
-- signed-in account (including a brand-new, unverified signup) call
-- storage.from('teacher-uploads').list(...) and enumerate/download
-- every teacher's application photo, certificate, and intro video -
-- including pending/rejected applications never shown on any public
-- page. This only governs the AUTHENTICATED list/download API; public
-- display (teacher.html img src, built via getPublicUrl - a pure
-- client-side string builder, no RLS involved) is on the separate
-- public-bucket serving path and is unaffected by this policy.
create policy "teacher_uploads_select_authenticated"
  on storage.objects for select
  to authenticated
  using (bucket_id = 'teacher-uploads' and (auth.uid() = owner or public.is_admin()));

-- === STUDENT DASHBOARD EXTRAS =====================================
-- how many lessons a student wants to take this week - powers the
-- weekly goal progress bar on student-dashboard.html.

alter table profiles add column weekly_lesson_goal integer not null default 3;

-- a student's personal word/phrase bank with a lightweight leveled
-- review schedule (see armusIsVocabDue in student-dashboard.html)

create table vocab_entries (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references profiles(id) on delete cascade,
  term text not null,
  meaning text not null,
  review_count integer not null default 0,
  last_reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  -- migration_32.sql: replaced the due-date review schedule above (kept,
  -- unused, no data loss) with something the student drives themselves -
  -- tag a word with a category, mark it known whenever they want. This
  -- create table was never updated to match, so a fresh install from
  -- this file alone got a vocab_entries table missing both columns the
  -- flashcard feature (student-dashboard.html) actually reads/writes,
  -- breaking every add/edit/mastered-toggle on it.
  category text not null default 'Genel',
  mastered boolean not null default false
);

alter table vocab_entries enable row level security;

create policy "vocab_entries_all_own"
  on vocab_entries for all
  using (auth.uid() = student_id)
  with check (auth.uid() = student_id);

-- vocab_entries: a teacher can also pin a word into a student's vault
-- mid-lesson (class.html's "Kelime Ekle" widget), scoped to students
-- they actually share a booking with.
create policy "vocab_entries_insert_teacher"
  on vocab_entries for insert
  with check (
    exists (
      select 1 from bookings b
      where b.teacher_id = auth.uid()::text
        and b.student_id = vocab_entries.student_id
    )
  );

-- a quick 1-5 self-rating a student can leave once per completed
-- lesson ("bugün ne kadar rahat konuştun?"), charted as a trend

create table confidence_checkins (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references profiles(id) on delete cascade,
  booking_id uuid not null references bookings(id) on delete cascade,
  score smallint not null check (score between 1 and 5),
  created_at timestamptz not null default now(),
  unique (student_id, booking_id)
);

alter table confidence_checkins enable row level security;

-- insert/update also verify booking_id is actually one of the caller's
-- own bookings (migration_67.sql) - the original single "for all" policy
-- only pinned student_id to the caller, unlike every other "own real
-- booking" policy in this file (reviews_insert_own_student,
-- disputes_insert_own, attendance_reports_insert_own_student all join
-- back to bookings the same way) - a student could otherwise insert a
-- checkin against any booking id that exists at all, polluting their
-- own confidence-trend chart (never anyone else's - checkins are only
-- ever readable by their own student_id).
create policy "confidence_checkins_select_own"
  on confidence_checkins for select
  using (auth.uid() = student_id);

create policy "confidence_checkins_insert_own"
  on confidence_checkins for insert
  with check (
    auth.uid() = student_id
    and exists (
      select 1 from bookings b
      where b.id = confidence_checkins.booking_id
        and b.student_id = auth.uid()
    )
  );

create policy "confidence_checkins_update_own"
  on confidence_checkins for update
  using (auth.uid() = student_id)
  with check (
    auth.uid() = student_id
    and exists (
      select 1 from bookings b
      where b.id = confidence_checkins.booking_id
        and b.student_id = auth.uid()
    )
  );

create policy "confidence_checkins_delete_own"
  on confidence_checkins for delete
  using (auth.uid() = student_id);

-- === CHAT ATTACHMENTS (STORAGE) ===================================
-- Public bucket, same trade-off as teacher-uploads: reads are open to
-- anyone with the URL (an unguessable path, not browsable), writes
-- just require being logged in.

-- allowed_mime_types/file_size_limit - see teacher-uploads above for why:
-- without this, any authenticated user could upload an .html/.svg file
-- with embedded script here too, via a direct API call (armusUploadChatAttachment
-- itself only ever sends image/video/audio, but that's client-side JS,
-- not an enforced restriction). Matches armusAttachmentTypeForFile
-- (messages.js).
insert into storage.buckets (id, name, public, allowed_mime_types, file_size_limit)
values (
  'chat-attachments', 'chat-attachments', true,
  -- application/pdf: a PDF sent in a chat (migration_138.sql)
  array['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime', 'audio/webm', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'application/pdf'],
  26214400 -- 25MB
)
on conflict (id) do update set
  allowed_mime_types = excluded.allowed_mime_types,
  file_size_limit = excluded.file_size_limit;

create policy "chat_attachments_insert_authenticated"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'chat-attachments');

-- same ownership gap as teacher_uploads_update/delete_authenticated
-- above - without this, any authenticated user could overwrite or
-- delete any chat attachment, including ones from a conversation they
-- were never part of, once they had (or guessed) its path. messages.js's
-- armusUploadChatAttachment always writes a fresh, timestamped path and
-- the app never calls storage.remove() itself, so this doesn't affect
-- any real flow.
create policy "chat_attachments_update_authenticated"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'chat-attachments' and auth.uid() = owner)
  with check (bucket_id = 'chat-attachments' and auth.uid() = owner);

create policy "chat_attachments_delete_authenticated"
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'chat-attachments' and auth.uid() = owner);

-- migration_68.sql: "bucket_id = 'chat-attachments'" alone let ANY
-- signed-in account (including a brand-new signup, no relation to any
-- conversation at all) call storage.from('chat-attachments').list(...)
-- and enumerate/download every photo, video, and voice message ever
-- exchanged between any student and any teacher, not just their own
-- conversations - messages.js's upload paths ("<conversation_id>/...")
-- are trivially enumerable via list() once bucket_id alone is enough to
-- see them. Wrapped in a function (rather than inlined into the policy)
-- so a malformed/unexpected object name can never turn into a raw
-- ::uuid cast error breaking the whole query - it just evaluates to
-- "not a participant" instead.
create or replace function public.is_chat_attachment_participant(object_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  conv_id uuid;
begin
  begin
    conv_id := split_part(object_name, '/', 1)::uuid;
  exception when others then
    return false;
  end;

  return exists (
    select 1 from conversations c
    where c.id = conv_id
      and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
  );
end;
$$;

create policy "chat_attachments_select_authenticated"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'chat-attachments'
    and (auth.uid() = owner or public.is_chat_attachment_participant(name) or public.is_admin())
  );

-- === TEACHER AVAILABILITY (WEEKLY, DRAG-EDITED) ===================
-- { "1": ["14:00","14:30"], ... } - keyed by day-of-week
-- (JS getDay() index as a string, "0" = Sunday .. "6" = Saturday), not
-- a real date: a recurring weekly pattern the teacher edits as
-- draggable blocks on the dashboard. Deliberately not one of the
-- fields profiles_lock_teacher_fields blocks (like is_online/income_goal)
-- - a teacher needs to update this instantly and often.

alter table profiles add column availability_dates jsonb not null default '{}';

-- === TIMEZONES (migration_37.sql) =================================
-- lesson_date/lesson_time are plain wall-clock strings with no zone of
-- their own - they mean whatever the TEACHER's calendar grid meant when
-- they set their availability, in the teacher's own local time.
--
-- profiles.timezone: which IANA zone this person is currently in,
-- auto-detected client-side (Intl.DateTimeFormat().resolvedOptions().timeZone,
-- see auth.js armusGetSession) and kept fresh on every login/session
-- check. Used to format lesson-time notifications (send-lesson-reminder)
-- in each recipient's own current time.
alter table profiles add column if not exists timezone text not null default 'Europe/Istanbul';

-- bookings.teacher_timezone (same shape - a snapshot of the teacher's
-- profiles.timezone at booking time) is declared up in the BOOKINGS
-- section instead, since reviews_insert_own_student needs it earlier in
-- this file than this section runs.

-- === LESSON REMINDER EMAILS =======================================
-- Runs every 10 minutes: any lesson starting 50-70 minutes from now that
-- hasn't been reminded about yet gets a call to send-lesson-reminder (one
-- HTTP call per matching booking). The Edge Function itself marks
-- reminder_sent = true, and only after the email really went out - so a
-- failed HTTP call here just gets retried on the next run instead of
-- silently skipping that booking forever.
--
-- send-lesson-reminder must have "Verify JWT" turned OFF (same as
-- payment-callback) since this call carries no Supabase auth token -
-- which is why it also needs the x-armus-trigger-secret header below
-- (migration_66.sql), same reason and same secret as the review-reminder
-- cron just under this one: without it, anyone who guessed a real
-- booking_id could call send-lesson-reminder directly.

create extension if not exists pg_cron with schema extensions;
create extension if not exists pg_net with schema extensions;

select cron.schedule(
  'armus-lesson-reminders',
  '*/10 * * * *',
  $$
  select net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/send-lesson-reminder',
    headers := public.armus_trigger_headers(),
    body := jsonb_build_object('booking_id', b.id)
  )
  from bookings b
  where b.reminder_sent = false
    and b.status = 'confirmed'
    and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
        between now() + interval '50 minutes' and now() + interval '70 minutes'
  $$
);

-- === LEAVE-A-REVIEW EMAILS =========================================
-- Same shape as the reminder cron above, but the other end of the
-- lesson: runs every 10 minutes, matches any lesson that ENDED 10-40
-- minutes ago (ARMUS_LESSON_MINUTES = 50, bookings.js) and hasn't had
-- its review email sent yet. The 30-minute-wide window against a
-- 10-minute schedule is the same deliberate overlap as the reminder
-- cron - a retry safety net for a failed call, not a bug. Only the
-- student gets this one (send-review-reminder) - reviews_insert_own_student
-- already requires the booking not be cancelled (migration_61.sql), so
-- no need to check status here beyond 'confirmed'.
--
-- send-review-reminder must have "Verify JWT" turned OFF, same as
-- send-lesson-reminder.

select cron.schedule(
  'armus-review-reminders',
  '*/10 * * * *',
  $$
  select net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/send-review-reminder',
    headers := public.armus_trigger_headers(),
    body := jsonb_build_object('booking_id', b.id)
  )
  from bookings b
  where b.review_email_sent = false
    and b.status = 'confirmed'
    and ((b.lesson_date + b.lesson_time::time + make_interval(mins => b.duration_minutes)) at time zone b.teacher_timezone)
        between now() - interval '40 minutes' and now() - interval '10 minutes'
  $$
);

-- === RECONCILE PAYMENTS (migration_110.sql) ===========================
-- Settles checkouts whose callback never came (the student closed the tab
-- after paying, a network blip).
-- iyzico's checkout token lives 30 minutes, so 35 minutes after a
-- checkout started its outcome is final. Each row is looked at once
-- (last_reconciled_at); the call is only made when there's something to
-- look at. payment-callback must keep "Verify JWT" OFF (iyzico calls it).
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
    where status in ('pending', 'failed')
      and last_reconciled_at is null
      and created_at < now() - interval '35 minutes'
      and created_at > now() - interval '48 hours'
  )
  $$
);

-- === IP ADDRESS RETENTION (migration_75.sql) =======================
-- gizlilik-politikasi.html (Privacy Policy) promises the IP address
-- collected from the contact form is kept "kısa süreliğine" (briefly),
-- purely to prevent abuse - until this migration nothing ever actually
-- deleted it, on this table or on site_chat_logs' identical one. Nulls
-- ip_address (never the row - the message/reply content itself is a
-- real support/quality-review record worth keeping) once it's 30 days
-- past being useful for the 1-hour rate-limit window either logger
-- actually needs.

select cron.schedule(
  'armus-purge-old-ip-addresses',
  '0 4 * * *', -- once a day, 04:00 UTC
  $$
  update contact_messages
  set ip_address = null
  where ip_address is not null
    and created_at < now() - interval '30 days';

  update site_chat_logs
  set ip_address = null
  where ip_address is not null
    and created_at < now() - interval '30 days';
  $$
);

-- === MARKETPLACE TEACHER STATS (aggregate, RLS-safe) ================
-- teachers.html/teacher.html show each teacher's "completed lessons" /
-- "students taught" counts as a trust signal. marketplace.js used to get
-- these by running a plain `bookings.select("*")` client-side and
-- counting rows itself - but bookings_select_participant only ever
-- returns rows the CALLER is a participant in (or an admin), so for
-- every viewer except that exact teacher looking at their own listing,
-- this silently returned almost nothing: an anonymous visitor (no
-- auth.uid() at all) got zero rows for every teacher, and a signed-in
-- student got counted only the bookings they personally had, not the
-- teacher's real totals. The public marketplace's core trust signal was
-- wrong for nearly all traffic.
--
-- This aggregates server-side (security definer, bypasses RLS) and
-- returns only per-teacher COUNTS - no student identity, no individual
-- booking rows - so it's safe to expose to anyone, same trust boundary
-- as masked_reviews (migration_67.sql).
create or replace function public.teacher_marketplace_stats()
returns table (teacher_id text, completed_count bigint, student_count bigint)
language sql
security definer
stable
set search_path = public
as $$
  select
    b.teacher_id,
    count(*) filter (
      where b.lesson_date < (now() at time zone b.teacher_timezone)::date
    ) as completed_count,
    count(distinct b.student_id) as student_count
  from bookings b
  where b.status <> 'cancelled'
  group by b.teacher_id;
$$;

grant execute on function public.teacher_marketplace_stats() to anon, authenticated;

-- migration_91.sql: same reasoning as teacher_marketplace_stats above -
-- the marketplace grid (armusGetRegisteredTeachers, marketplace.js) used
-- to download the ENTIRE site-wide reviews table (masked_reviews.select("*") -
-- every review's full comment and reviewer name, for every teacher) just
-- to average two numbers per teacher card, which never shows a review's
-- actual text. This aggregates server-side instead - a teacher's own
-- profile page still fetches that one teacher's real reviews, where the
-- text/name are actually shown.
create or replace function public.teacher_review_stats()
returns table (teacher_id text, avg_rating numeric, review_count bigint)
language sql
security definer
stable
set search_path = public
as $$
  select
    r.teacher_id,
    round(avg(r.stars)::numeric, 1) as avg_rating,
    count(*) as review_count
  from reviews r
  group by r.teacher_id;
$$;

grant execute on function public.teacher_review_stats() to anon, authenticated;

-- === PUBLIC-SAFE PROFILE VIEW (name-masking) =========================
-- "A teacher's full real name is never shown to a student" (see
-- auth.js's armusShortDisplayName comment - it's there so a student
-- can't take a teacher's name off ARMUS and contact them elsewhere,
-- defeating the platform's commission) was only ever enforced by
-- truncating the name at RENDER time in the client. The raw API
-- response from a plain `profiles.select(...)` still carried the real
-- full name over the wire regardless - trivially visible to any student
-- via devtools' Network tab or Console, no exploit needed. marketplace.js
-- and messages.js now read from this view instead of the raw table for
-- every place a student (or anonymous visitor) sees a teacher's name.
--
-- Its WHERE clause reproduces the old profiles_select_public_or_own
-- policy's public branch (status = 'approved') plus the
-- conversation-partner predicate migration_70.sql removed from the
-- base table's own RLS (it's evaluated here instead, scoped to this
-- view's safe column list) - only the `name` column's content changes,
-- and only for a teacher row, and only when the viewer isn't
-- that teacher themselves or an admin.

create or replace function public.short_display_name(full_name text)
returns text
language sql
immutable
as $$
  select case
    when array_length(regexp_split_to_array(trim(coalesce(full_name, '')), '\s+'), 1) < 2
      then coalesce(nullif(trim(coalesce(full_name, '')), ''), 'Öğretmen')
    else
      (regexp_split_to_array(trim(full_name), '\s+'))[1] || ' ' ||
      left(
        (regexp_split_to_array(trim(full_name), '\s+'))[
          array_length(regexp_split_to_array(trim(full_name), '\s+'), 1)
        ],
        1
      ) || '.'
  end;
$$;

create or replace view public.masked_profiles
as
select
  p.id,
  case
    when auth.uid() = p.id then p.name
    when public.is_admin() then p.name
    when p.role = 'teacher' then public.short_display_name(p.name)
    else p.name
  end as name,
  p.photo_url,
  p.video_url,
  p.title,
  p.price,
  p.subject_taught,
  p.availability,
  p.bio,
  p.languages,
  p.weekly_availability,
  p.availability_dates,
  p.is_online,
  p.timezone,
  p.is_banned,
  p.hidden_from_new_students,
  p.hidden_until,
  p.role,
  p.status,
  -- migration_85.sql, appended at the end: CREATE OR REPLACE VIEW only
  -- adds columns after the existing ones
  p.last_active_at,
  -- migration_133.sql: where a teacher is from (the application form's
  -- "Doğum ülkesi"), for the flag on the app's teacher profile - a
  -- student's row gets null
  case when p.role = 'teacher' then p.country end as country
from public.profiles p
where
  p.status = 'approved'
  or auth.uid() = p.id
  or public.is_admin()
  or exists (
    select 1 from public.conversations c
    where (c.student_id = auth.uid() and c.teacher_id = p.id)
       or (c.teacher_id = auth.uid() and c.student_id = p.id)
  );

grant select on public.masked_profiles to anon, authenticated;

-- === PUBLIC-SAFE REVIEWS VIEW (name-masking) ==========================
-- Same bug, same fix, for reviews.student_name (migration_67.sql):
-- reviews_select_own_or_admin above only lets the reviewing student, the
-- reviewed teacher, and admins read the raw row - everyone else
-- (marketplace.js, teacher.html, armusGetReviewsForTeacher) reads this
-- view instead, which reuses short_display_name() the same way
-- masked_profiles does. Review rows themselves stay fully public (no
-- WHERE clause here) - only the name column's content changes.
-- migration_124.sql: the reviewer's account id and the booking id are
-- only shown to the reviewer, the reviewed teacher and admins too.
-- declared here because this view reads it - see LEVEL TEST further down
create table if not exists public.level_test_results (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  user_id uuid references public.profiles(id) on delete set null,
  claim_token uuid not null default gen_random_uuid(),
  claimed_at timestamptz,
  level text not null check (level in ('A1', 'A2', 'B1', 'B2', 'C1', 'C2')),
  goal text check (goal in ('yds', 'ielts', 'work', 'speaking', 'travel', 'school')),
  grammar smallint not null check (grammar between 0 and 100),
  vocabulary smallint not null check (vocabulary between 0 and 100),
  reading smallint not null check (reading between 0 and 100),
  correct smallint not null check (correct between 0 and 40),
  skipped smallint not null check (skipped between 0 and 40),
  duration_seconds integer check (duration_seconds between 0 and 7200)
);

create index if not exists level_test_results_created_idx on public.level_test_results (created_at);
create index if not exists level_test_results_user_idx on public.level_test_results (user_id);

alter table public.level_test_results enable row level security;

create or replace view public.masked_reviews
as
select
  r.id,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then r.booking_id
  end as booking_id,
  r.teacher_id,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then r.student_id
  end as student_id,
  case
    when auth.uid() = r.student_id then r.student_name
    when auth.uid()::text = r.teacher_id then r.student_name
    when public.is_admin() then r.student_name
    else public.short_display_name(r.student_name)
  end as student_name,
  r.stars,
  r.comment,
  r.created_at,
  -- migration_135.sql: the reviewing student's country (their own
  -- profiles.country, set in the app's Profili düzenle / settings.html),
  -- for the flag beside their name on the app's teacher profile
  (
    select case when p.role = 'student' then nullif(trim(p.country), '') end
    from public.profiles p
    where p.id = r.student_id
  ) as student_country,
  -- migration_136.sql: the reviewer's lessons with this teacher (started,
  -- not cancelled), when the latest started, and their level-test goal -
  -- for the app's "Yorumlar" page
  lessons.n as student_lessons,
  lessons.last_at as student_last_lesson_at,
  (
    select t.goal
    from public.level_test_results t
    where t.user_id = r.student_id and t.goal is not null
    order by t.created_at desc
    limit 1
  ) as student_goal
from public.reviews r
left join lateral (
  select
    count(*)::integer as n,
    max((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) as last_at
  from public.bookings b
  where b.student_id = r.student_id
    and b.teacher_id = r.teacher_id
    and b.status <> 'cancelled'
    and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone <= now()
) lessons on true;

grant select on public.masked_reviews to anon, authenticated;

-- === WITHDRAWAL REQUESTS (migration_93.sql) ============================
-- A request queue for a teacher to cash out their earnings, not a real
-- payment rail - ARMUS has no bank payout integration, so a request here
-- just tells the admin team "this teacher wants ₺X sent to this IBAN";
-- the actual bank transfer still happens manually, outside the app, same
-- as every other admin-reviewed action in this codebase. The requested
-- amount is NOT re-validated against the teacher's real lifetime
-- earnings server-side - dashboard.html's own earnings-history math
-- already applies the current commission tier retroactively as an
-- estimate, and reproducing that (plus the trial-conversion logic) in a
-- trigger would just be a second copy of the same approximation to keep
-- in sync. The admin processing a request is the real check.
create table withdrawal_requests (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references profiles(id) on delete cascade,
  amount numeric not null check (amount > 0),
  iban text not null,
  iban_name text not null,
  note text,
  status text not null default 'pending' check (status in ('pending', 'paid', 'rejected')),
  admin_note text,
  requested_at timestamptz not null default now(),
  processed_at timestamptz,
  -- migration_122.sql: set null - an admin who processed a request can
  -- still delete their account
  processed_by uuid references profiles(id) on delete set null
);

alter table withdrawal_requests enable row level security;

create index withdrawal_requests_teacher_id_idx on withdrawal_requests(teacher_id);
create index withdrawal_requests_status_idx on withdrawal_requests(status);

create policy "withdrawal_requests_select_own_or_admin"
  on withdrawal_requests for select
  using (auth.uid() = teacher_id or public.is_admin());

create policy "withdrawal_requests_insert_own"
  on withdrawal_requests for insert
  with check (
    auth.uid() = teacher_id
    and status = 'pending'
    and coalesce((select status from profiles where id = auth.uid()), '') = 'approved'
    and coalesce((select is_banned from profiles where id = auth.uid()), false) = false
  );

create policy "withdrawal_requests_update_admin_only"
  on withdrawal_requests for update
  using (public.is_admin())
  with check (public.is_admin());

-- migration_95.sql: the unguessable secret in a teacher's subscribable
-- calendar-feed URL (dashboard.html's Uygunluk tab) - a calendar app
-- can't carry a Supabase session, so the feed is read through an
-- unauthenticated Edge Function instead of RLS, with this token standing
-- in for auth. Deliberately NOT added to enforce_teacher_profile_lock's
-- locked-field lists - like is_online/availability_dates, a teacher needs
-- to regenerate it instantly (if the URL ever leaks) with no admin
-- approval step in the way of a security action.
alter table profiles add column if not exists calendar_token uuid not null default gen_random_uuid();

-- === BLOCKED STUDENTS (migration_96.sql) ================================
-- Lets a teacher block one specific student from ever booking them
-- again (an abusive student, a repeat no-show, etc) - teacher-initiated
-- and scoped to that one teacher, unlike profiles.is_banned (platform-
-- wide, admin-only).
--
-- Enforcement has to live in a BEFORE INSERT trigger on bookings, not
-- an insert RLS policy: bookings has no client-facing insert policy at
-- all (every booking is created by a service-role Edge Function -
-- payment-callback after a real charge, or create-payment's
-- credit-covered path - see migration_22.sql), so RLS can't be the
-- choke point. A trigger fires for service-role inserts too, same as
-- messages_block_contact_sharing/enforce_no_contact_sharing above
-- (migration_16.sql) which this mirrors.
create table blocked_students (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references profiles(id) on delete cascade,
  student_id uuid not null references profiles(id) on delete cascade,
  blocked_at timestamptz not null default now(),
  unique (teacher_id, student_id)
);

-- migration_101.sql: why the teacher blocked this student - required by
-- the dashboard.html block modal going forward; nullable here only
-- because it's a plain `alter table add column` on a table that may
-- already have rows from before this existed.
alter table blocked_students add column if not exists reason text
  check (reason in ('harassment', 'payment_bypass', 'scam', 'dont_want_to_teach', 'other'));
alter table blocked_students add column if not exists reason_note text;

alter table blocked_students enable row level security;

create policy "blocked_students_select_own"
  on blocked_students for select
  using (auth.uid() = teacher_id);

create policy "blocked_students_write_own"
  on blocked_students for all
  using (auth.uid() = teacher_id)
  with check (auth.uid() = teacher_id);

-- teacher_id on bookings is text, not uuid (demo teachers aren't real
-- Supabase users - see the BOOKINGS section's own comment on this), so
-- the join casts blocked_students.teacher_id to text to compare.
create or replace function public.enforce_teacher_block()
returns trigger
language plpgsql
as $$
declare
  is_blocked boolean;
begin

  select exists (
    select 1 from blocked_students bs
    where bs.student_id = new.student_id
      and bs.teacher_id::text = new.teacher_id
  ) into is_blocked;

  -- AR008 (migration_123.sql): create-payment / payment-callback read it
  if is_blocked then
    raise exception using errcode = 'AR008', message = 'teacher_blocked_student: bu ogretmen bu ogrenciyle yeni bir rezervasyonu engellemis';
  end if;

  return new;
end;
$$;

create trigger bookings_enforce_teacher_block
  before insert on bookings
  for each row execute procedure public.enforce_teacher_block();

-- migration_101.sql: the booking trigger above only ever stopped a NEW
-- booking - messaging (conversations_insert_participant/messages_insert_own,
-- declared earlier in this file) never checked blocked_students at all,
-- so a blocked student could still open a new conversation or keep
-- messaging in an old one. These two functions close that gap (see the
-- updated policies below) and give a blocked student a way to find out
-- they're blocked (am_i_blocked_by - mesajlar.html calls this to show a
-- clear notice instead of letting the message just silently fail).
-- (is_pair_blocked itself is declared above, before the message policies
-- that use it)

-- deliberately takes no student_id argument - always checks the CALLER
-- (auth.uid()), so one student can never use this to learn whether some
-- OTHER student is blocked.
create or replace function public.am_i_blocked_by(p_teacher_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select public.is_pair_blocked(p_teacher_id, auth.uid());
$$;

-- === SUPPORT TICKETS (migration_97.sql) =================================
-- An internal support ticket system between a teacher and the ARMUS
-- admin team - dashboard.html's "Destek" panel to open a ticket and
-- reply, admin.html's "Destek Talepleri" panel to see every ticket and
-- reply/close it. Deliberately separate from conversations/messages
-- (student<->teacher chat) - this is teacher<->platform, has no "two
-- matched users" relationship to establish, and shouldn't be subject
-- to messages' contact-sharing filter or per-conversation rate limit.
--
-- No email notification on a new ticket/reply (unlike reviews/messages)
-- - same as pending_changes and withdrawal_requests, the admin panel's
-- own badge count is the notification.
create table support_tickets (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references profiles(id) on delete cascade,
  subject text not null,
  status text not null default 'open' check (status in ('open', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table support_ticket_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references support_tickets(id) on delete cascade,
  sender_id uuid not null references profiles(id) on delete cascade,
  sender_role text not null check (sender_role in ('teacher', 'admin')),
  body text not null,
  created_at timestamptz not null default now()
);

alter table support_tickets enable row level security;
alter table support_ticket_messages enable row level security;

create index support_tickets_teacher_id_idx on support_tickets(teacher_id);
create index support_ticket_messages_ticket_id_idx on support_ticket_messages(ticket_id);

create policy "support_tickets_select_own_or_admin"
  on support_tickets for select
  using (auth.uid() = teacher_id or public.is_admin());

create policy "support_tickets_insert_own"
  on support_tickets for insert
  with check (auth.uid() = teacher_id and status = 'open');

-- broad on purpose, same shape as messages_update_participant - either
-- side can open/close the ticket (a teacher closing their own resolved
-- issue, an admin closing a handled one, or an admin reopening one that
-- needs more attention)
create policy "support_tickets_update_own_or_admin"
  on support_tickets for update
  using (auth.uid() = teacher_id or public.is_admin())
  with check (auth.uid() = teacher_id or public.is_admin());

create policy "support_ticket_messages_select_participant"
  on support_ticket_messages for select
  using (
    exists (
      select 1 from support_tickets t
      where t.id = ticket_id
        and (t.teacher_id = auth.uid() or public.is_admin())
    )
  );

create policy "support_ticket_messages_insert_participant"
  on support_ticket_messages for insert
  with check (
    sender_id = auth.uid()
    and (
      (sender_role = 'teacher' and exists (
        select 1 from support_tickets t where t.id = ticket_id and t.teacher_id = auth.uid()
      ))
      or (sender_role = 'admin' and public.is_admin())
    )
  );

-- a new message bumps the ticket's updated_at (so admin.html can sort
-- by most-recently-active) and, if the TEACHER replies to a ticket the
-- admin had already closed, reopens it - mirrors how a real support
-- inbox behaves, so a teacher's follow-up never silently lands in a
-- closed thread nobody is watching
create or replace function public.support_ticket_bump_on_message()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update support_tickets
  set updated_at = now(),
      status = case when new.sender_role = 'teacher' then 'open' else status end
  where id = new.ticket_id;
  return new;
end;
$$;

create trigger support_ticket_messages_bump
  after insert on support_ticket_messages
  for each row execute procedure public.support_ticket_bump_on_message();

-- === PUSH NOTIFICATIONS (migration_98.sql) ==============================
-- Real browser push notifications (Web Push API) for a teacher's new
-- bookings and new messages - unlike every other notification so far,
-- this reaches the teacher even when ARMUS isn't open in any tab (a
-- service worker, registered once, keeps listening).
--
-- push_subscriptions stores what navigator.serviceWorker.ready.pushManager
-- .subscribe() returns (endpoint + the two public keys a push service
-- needs to encrypt payloads for this exact device/browser) - see
-- push-notifications.js and sw.js. user_id (not "teacher_id") since the
-- mechanism itself is generic to any profile, even though only
-- dashboard.html's teacher-facing "Bildirimler" section offers the
-- subscribe toggle today.
create table push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);

alter table push_subscriptions enable row level security;

create index push_subscriptions_user_id_idx on push_subscriptions(user_id);

create policy "push_subscriptions_select_own"
  on push_subscriptions for select
  using (auth.uid() = user_id);

create policy "push_subscriptions_insert_own"
  on push_subscriptions for insert
  with check (auth.uid() = user_id);

-- lets the client armusSupabase.from("push_subscriptions").upsert(...,
-- {onConflict:"endpoint"}) when the SAME browser subscribes again
-- (push services sometimes rotate a subscription's endpoint/keys)
create policy "push_subscriptions_update_own"
  on push_subscriptions for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "push_subscriptions_delete_own"
  on push_subscriptions for delete
  using (auth.uid() = user_id);

-- fires a push to the teacher on a new booking - mirrors
-- notify_new_message above but needs its OWN trigger since bookings has
-- no notification trigger at all yet (the "booking confirmed" EMAIL is
-- sent inline by payment-callback/create-payment instead of via a
-- trigger). bookings.teacher_id is text (demo teachers aren't real
-- profiles) - the edge function checks it's a real uuid before looking
-- up push_subscriptions, the same isUuid guard cancel-booking/
-- payment-callback/send-lesson-reminder already use for this column.
create or replace function public.notify_push_new_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/send-push-notification',
    headers := public.armus_trigger_headers(),
    body := jsonb_build_object('type', 'booking_new', 'booking_id', new.id)
  );
  return new;
end;
$$;

create trigger bookings_notify_push
  after insert on bookings
  for each row execute procedure public.notify_push_new_booking();

-- === APP PUSH NOTIFICATIONS (migration_111.sql) ========================
-- One row per phone the ARMUS app is signed in on: the Expo push token
-- from expo-notifications (mobile/lib/push.ts). send-push-notification
-- sends to these through Expo's push service alongside the browser
-- push_subscriptions above - a new booking (teacher), a new message, and
-- a "your lesson starts soon" reminder (both sides, sent by
-- send-lesson-reminder). A token Expo reports as gone
-- (DeviceNotRegistered) is deleted there.
create table expo_push_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references profiles(id) on delete cascade,
  token text not null unique,
  platform text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table expo_push_tokens enable row level security;

create index expo_push_tokens_user_id_idx on expo_push_tokens(user_id);

create policy "expo_push_tokens_select_own"
  on expo_push_tokens for select
  using (auth.uid() = user_id);

create policy "expo_push_tokens_delete_own"
  on expo_push_tokens for delete
  using (auth.uid() = user_id);

-- The app registers its token through this rather than a plain upsert: a
-- phone someone else used before (signed out without the app getting the
-- chance to remove its row, or a reinstall that kept the token) would
-- otherwise hold another user's row, which RLS rightly won't let this
-- user overwrite - and the phone would keep getting that other person's
-- notifications. Having the token means having the phone, so the row
-- simply moves to whoever signed in on it last.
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
  if p_token is null or p_token !~ '^(Exponent|Expo)PushToken\[[^]]+\]$' then
    raise exception 'invalid push token';
  end if;

  insert into expo_push_tokens (user_id, token, platform)
  values (auth.uid(), p_token, left(p_platform, 20))
  on conflict (token) do update
    set user_id = excluded.user_id,
        platform = excluded.platform,
        updated_at = now();
end;
$$;

revoke all on function public.register_expo_push_token(text, text) from public, anon;
grant execute on function public.register_expo_push_token(text, text) to authenticated;

-- migration_129.sql: the app takes its token off the account when it signs
-- out - also after the session is gone (the plain delete above needs it),
-- so a signed-out phone stops getting that person's notifications. Having
-- the token means having the phone, as above.
create or replace function public.unregister_expo_push_token(p_token text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_token is null or p_token !~ '^(Exponent|Expo)PushToken\[[^]]+\]$' then
    return;
  end if;
  delete from expo_push_tokens where token = p_token;
end;
$$;

revoke all on function public.unregister_expo_push_token(text) from public;
grant execute on function public.unregister_expo_push_token(text) to anon, authenticated;

-- === LOGIN ATTEMPT THROTTLING (migration_99.sql) ========================
-- A temporary, auto-expiring throttle on repeated failed logins for ONE
-- email address (6 failed attempts / 15 minutes, reset immediately on a
-- successful login) - see login-with-throttle Edge Function, which
-- routes every sign-in through this instead of calling Supabase Auth's
-- signInWithPassword directly from the client. Deliberately short/
-- auto-resetting rather than a hard account lock an admin has to clear -
-- a long/permanent lock keyed only by email is itself a denial-of-
-- service vector (anyone who knows a teacher's email could lock them
-- out on demand just by failing their password a few times).
--
-- reserve_login_attempt/resolve_login_attempt are two separate calls
-- (not one plain check-then-insert) so the reservation itself happens
-- atomically, under a per-email advisory lock, BEFORE the real password
-- check runs - a flood of concurrent requests for the same email is
-- fully serialized through that lock, so concurrency can't be used to
-- slip more than 6 attempts past the count (same race class
-- claim_verification_send already guards against for verification-code
-- sends).
create table login_attempts (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  succeeded boolean not null default false,
  created_at timestamptz not null default now()
);

alter table login_attempts enable row level security;
-- no policies - this table is only ever touched by the SECURITY DEFINER
-- functions below (called via the service-role client inside the
-- login-with-throttle Edge Function), never directly by any client

create index login_attempts_email_created_idx on login_attempts(email, created_at);

create or replace function public.reserve_login_attempt(p_email text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  recent_failures int;
  new_id uuid;
  normalized_email text := lower(p_email);
begin
  perform pg_advisory_xact_lock(hashtext(normalized_email));

  select count(*) into recent_failures
  from login_attempts
  where email = normalized_email
    and succeeded = false
    and created_at > now() - interval '15 minutes';

  if recent_failures >= 6 then
    return null;
  end if;

  insert into login_attempts (email, succeeded) values (normalized_email, false)
  returning id into new_id;

  return new_id;
end;
$$;

create or replace function public.resolve_login_attempt(p_id uuid, p_succeeded boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  target_email text;
begin
  update login_attempts set succeeded = p_succeeded where id = p_id
  returning email into target_email;

  if p_succeeded and target_email is not null then
    delete from login_attempts
    where email = target_email
      and succeeded = false
      and id <> p_id;
  end if;
end;
$$;

-- === TRIAL NO-SHOW ESCALATION LADDER (migration_100.sql) ================
-- A Preply-style escalating penalty ladder specifically for TRIAL-lesson
-- no-shows - a brand-new student's first impression. The existing
-- attendance system above already hides a teacher from new students on
-- any upheld no-show and escalates flat thresholds regardless of
-- booking type (3-in-30-days -> hidden from EVERYONE 14 days,
-- 10-lifetime -> permanent ban) - that stays exactly as it is, as the
-- harsher backstop. This adds a SEPARATE, finer-grained, per-occurrence
-- ladder that only counts upheld TRIAL no-shows and, same as the rest
-- of this system, only ever hides the teacher from NEW students
-- (existing students are never affected):
--   1st upheld trial no-show: hidden until the teacher acknowledges
--     (no time gate at all - available to clear immediately).
--   2nd: hidden >= 7 days AND until acknowledged (whichever is later).
--   3rd: hidden 14 days, then a self-service "make visible" action.
--   4th: hidden 30 days, then self-service.
--   5th and beyond: hidden 730 days (~2 years), then self-service.
-- Getting re-shown is never automatic past tier 1 - the teacher must
-- act (self_unhide_from_new_students below), same as Preply's "Make
-- visible" button.
alter table profiles add column if not exists trial_noshow_count integer not null default 0;
alter table profiles add column if not exists trial_hidden_tier integer not null default 0;
alter table profiles add column if not exists trial_unhide_eligible_at timestamptz;
alter table profiles add column if not exists trial_unhide_requires_ack boolean not null default false;

-- the teacher's own self-service "make visible" action (Preply's "Make
-- visible" button) - returns 'ok' on success, 'not_eligible' if the
-- wait isn't over yet, 'ack_required' if tier 1/2 needs p_ack=true
-- first, or 'no_action' if this teacher isn't currently in a
-- trial-no-show hide at all. SECURITY DEFINER + the trusted session
-- flag so it can clear hidden_from_new_students despite
-- enforce_teacher_profile_lock, but it only ever touches auth.uid()'s
-- OWN row and only the trial-ladder fields - never is_banned/hidden_until
-- (the harsher, non-self-service tiers).
create or replace function public.self_unhide_from_new_students(p_ack boolean default false)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  t record;
begin
  select * into t from profiles where id = auth.uid();
  if t is null then
    return 'no_action';
  end if;

  -- migration_104.sql: reads the penalty itself, not hidden_reason
  if t.penalty_hide_reason is distinct from 'trial_no_show' or t.trial_hidden_tier = 0 then
    return 'no_action';
  end if;

  -- migration_104.sql: a report still waiting for review keeps the hide
  -- in place (dashboard.html never even offers the button then - this
  -- closes the direct-RPC path to escaping a pending report's hide early).
  -- migration_121.sql: only a no-show report hides (migration_112.sql) -
  -- a late or technical one waiting for review no longer blocks this
  if exists (
    select 1 from attendance_reports
    where teacher_id = auth.uid()::text and status in ('open', 'explained')
      and type = 'no_show'
  ) then
    return 'not_eligible';
  end if;

  if t.trial_unhide_eligible_at is null or now() < t.trial_unhide_eligible_at then
    return 'not_eligible';
  end if;

  if t.trial_unhide_requires_ack and not p_ack then
    return 'ack_required';
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  update profiles
  set hidden_from_new_students = false,
      hidden_reason = null,
      hidden_at = null,
      penalty_hide_reason = null,
      trial_hidden_tier = 0,
      trial_unhide_eligible_at = null,
      trial_unhide_requires_ack = false
  where id = auth.uid();

  return 'ok';
end;
$$;

-- === BAN -> CANCEL UPCOMING LESSONS (migration_104.sql) =================
-- A teacher banned by the 10-upheld-no-shows rule (handle_attendance_report_resolution)
-- used to keep every lesson they already had booked: students still saw
-- them in my-lessons.html with a working "Derse Katıl" button and could
-- join class.html's room with someone ARMUS had just closed for not
-- showing up. The ban itself now cancels every not-yet-started confirmed
-- lesson for that teacher - same outcome as a teacher/admin cancelling
-- each by hand through cancel-booking: a lesson credit back whenever the
-- lesson was actually paid for (refund_booking_to_credit), plus an email
-- to each student (notify-lessons-cancelled Edge Function - Verify JWT
-- off, same TRIGGER_SECRET header as the other trigger-fired functions).
-- migration_110.sql: students with unused package lessons with this
-- teacher are told too (refund or move them - my-lessons.html).
create or replace function public.cancel_banned_teacher_future_lessons()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  b record;
  cancelled_ids uuid[] := '{}';
begin
  for b in
    update bookings
    set status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin'
    where teacher_id = new.id::text
      and status = 'confirmed'
      and ((lesson_date + lesson_time::time) at time zone teacher_timezone) > now()
    returning id
  loop
    perform public.refund_booking_to_credit(b.id);
    cancelled_ids := cancelled_ids || b.id;
  end loop;

  -- students holding package lessons with this teacher hear about it too
  -- (refund or move them - my-lessons.html), even with nothing booked
  if coalesce(array_length(cancelled_ids, 1), 0) > 0
     or exists (
       select 1 from lesson_credits
       where teacher_id = new.id::text and source = 'package' and status = 'available'
     ) then
    perform net.http_post(
      url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/notify-lessons-cancelled',
      headers := public.armus_trigger_headers(),
      body := jsonb_build_object('booking_ids', to_jsonb(cancelled_ids), 'reason', 'teacher_banned', 'teacher_id', new.id)
    );
  end if;

  return new;
end;
$$;

create trigger profiles_cancel_lessons_on_ban
  after update on profiles
  for each row
  when (coalesce(old.is_banned, false) = false and new.is_banned = true)
  execute procedure public.cancel_banned_teacher_future_lessons();

-- === DELETING AN ACCOUNT (migration_141.sql) ===========================
-- delete-account calls these (service role) before the account goes.
-- A student: their lessons stay as "Silinmiş hesap"; one still to come is
-- their own cancellation - under 12 hours to go a late one (a regular
-- lesson paid to the teacher), otherwise a plain one. A teacher: their
-- students' lessons still to come are cancelled with a credit back, like
-- a ban above, and the students are emailed (notify-lessons-cancelled
-- "teacher_deleted").
create or replace function public.close_deleted_student_lessons(p_student_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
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
end;
$$;

revoke all on function public.close_deleted_student_lessons(uuid) from public, anon, authenticated;

create or replace function public.cancel_deleted_teacher_lessons(p_teacher_id uuid)
returns uuid[]
language plpgsql
security definer
set search_path = public
as $$
declare
  b record;
  cancelled_ids uuid[] := '{}';
begin
  for b in
    update bookings
    set status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin'
    where teacher_id = p_teacher_id::text
      and status = 'confirmed'
      and ((lesson_date + lesson_time::time) at time zone teacher_timezone) > now()
    returning id
  loop
    perform public.refund_booking_to_credit(b.id);
    cancelled_ids := cancelled_ids || b.id;
  end loop;
  return cancelled_ids;
end;
$$;

revoke all on function public.cancel_deleted_teacher_lessons(uuid) from public, anon, authenticated;


-- a checkout that started before the ban and finishes after it would
-- otherwise still create a booking nothing ever cancels - payment-callback
-- (and create-payment's credit path) treat AR002 like a taken slot: no
-- booking, a lesson credit instead.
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
  return new;
end;
$$;

create trigger bookings_enforce_teacher_not_banned
  before insert on bookings
  for each row execute procedure public.enforce_teacher_not_banned();

-- === ONE TRIAL PER TEACHER (migration_110.sql) ========================
-- A trial is only paid to the teacher if the student carries on with
-- them, so a student booking trial after trial with one teacher had them
-- working for free. A trial counts as taken unless it was cancelled with
-- nothing lost (a late cancellation still counts). AR005, like AR001/AR002:
-- create-payment refuses before any card step, payment-callback books a
-- paid trial that hits it as a regular lesson instead.

create or replace function public.has_taken_trial(p_student_id uuid, p_teacher_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from bookings b
    where b.student_id = p_student_id
      and b.teacher_id = p_teacher_id
      and b.type = 'trial'
      and (b.status <> 'cancelled' or coalesce(b.late_cancel, false))
  );
$$;

revoke all on function public.has_taken_trial(uuid, text) from public, anon, authenticated;

create or replace function public.enforce_one_trial_per_teacher()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.type <> 'trial' or new.status = 'cancelled' then
    return new;
  end if;

  -- two checkouts for the same pair finishing at once would both pass
  -- the check below without this
  perform pg_advisory_xact_lock(hashtextextended('armus-trial:' || new.student_id::text || ':' || new.teacher_id, 0));

  if public.has_taken_trial(new.student_id, new.teacher_id) then
    raise exception using errcode = 'AR005', message = 'trial_already_taken: bu ogrenci bu ogretmenle zaten deneme dersi aldi';
  end if;

  return new;
end;
$$;

create trigger bookings_enforce_one_trial
  before insert on bookings
  for each row execute procedure public.enforce_one_trial_per_teacher();

-- === STRANDED PACKAGE LESSONS (migration_110.sql) =====================
-- Package lessons (source = 'package') still on the balance whose teacher
-- can't teach this student anymore: banned, blocking them, or no longer
-- an approved teacher. A teacher who's only hidden for review isn't
-- stranded - that ends one way or the other.
create or replace function public.stranded_package_credits(p_student_id uuid, p_teacher_id text default null)
returns setof lesson_credits
language sql
stable
security definer
set search_path = public
as $$
  select c.* from lesson_credits c
  left join profiles t on t.id::text = c.teacher_id
  where c.student_id = p_student_id
    and c.status = 'available'
    and c.source = 'package'
    and (p_teacher_id is null or c.teacher_id = p_teacher_id)
    and (
      t.id is null
      or coalesce(t.is_banned, false)
      or coalesce(t.status, '') <> 'approved'
      or exists (
        select 1 from blocked_students bs
        where bs.teacher_id::text = c.teacher_id and bs.student_id = c.student_id
      )
    );
$$;

revoke all on function public.stranded_package_credits(uuid, text) from public, anon, authenticated;

-- what my-lessons.html shows: one row per teacher
create or replace function public.my_stranded_package_credits()
returns table (teacher_id text, teacher_name text, lessons integer, total_value numeric, refundable boolean)
language sql
stable
security definer
set search_path = public
as $$
  select c.teacher_id,
         max(c.teacher_name),
         count(*)::integer,
         coalesce(sum(c.value), 0),
         bool_and(c.value is not null and p.iyzico_payment_transaction_id is not null)
  from public.stranded_package_credits(auth.uid()) c
  left join pending_payments p on p.id = c.pending_payment_id
  group by c.teacher_id;
$$;

revoke all on function public.my_stranded_package_credits() from public, anon;
grant execute on function public.my_stranded_package_credits() to authenticated;

-- === RESCHEDULING + TEACHER CANCELLATION CAP (migration_107.sql) ======
-- Moving a lesson (reschedule-booking Edge Function): a student 12+
-- hours ahead moves it straight away to the teacher's open hours;
-- inside 12 hours it's a request the teacher answers; a teacher proposes
-- a new time the student answers. The same booking row moves - nothing
-- about money changes. reschedule_requests keeps every move as history;
-- only the Edge Function (service role) writes it.
-- A teacher can cancel at most 3 of their own lessons per calendar month
-- (their timezone); cancel-booking marks those with counts_as_teacher_cancel
-- (not when cancelling a blocked student's lessons), the trigger below
-- refuses the 4th (AR003). Admin cancellations never count.

create table if not exists reschedule_requests (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references bookings(id) on delete cascade,
  requested_by text not null check (requested_by in ('student', 'teacher')),
  requester_id uuid references profiles(id) on delete set null,
  old_date date not null,
  old_time text not null,
  new_date date not null,
  new_time text not null,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'withdrawn', 'cancelled')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create index if not exists reschedule_requests_booking_id_idx on reschedule_requests(booking_id);

-- at most one open request per lesson
create unique index if not exists reschedule_requests_one_pending
  on reschedule_requests(booking_id) where status = 'pending';

alter table reschedule_requests enable row level security;

drop policy if exists "reschedule_requests_select_participant_or_admin" on reschedule_requests;
create policy "reschedule_requests_select_participant_or_admin"
  on reschedule_requests for select
  using (
    public.is_admin()
    or exists (
      select 1 from bookings b
      where b.id = booking_id
        and (b.student_id = auth.uid() or b.teacher_id = auth.uid()::text)
    )
  );

-- Moves a booking, atomically with its request row. p_request_id given:
-- accepts that pending request. Not given: an instant student move,
-- recorded as an already-accepted request. Raises AR004 when the lesson
-- can't be moved anymore (cancelled, already started, request no longer
-- pending); AR001/23505 when the new slot overlaps another lesson.
-- Never callable by a client.
create or replace function public.apply_booking_reschedule(
  p_booking_id uuid,
  p_new_date date,
  p_new_time text,
  p_request_id uuid default null,
  p_requested_by text default null,
  p_requester_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  b record;
  req_id uuid := p_request_id;
begin
  select * into b from bookings where id = p_booking_id for update;

  if not found or b.status <> 'confirmed'
    or ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) <= now() then
    raise exception using errcode = 'AR004', message = 'reschedule_not_possible: lesson cancelled or already started';
  end if;

  if ((p_new_date + p_new_time::time) at time zone b.teacher_timezone) <= now() then
    raise exception using errcode = 'AR004', message = 'reschedule_not_possible: new time is in the past';
  end if;

  if req_id is not null then
    update reschedule_requests
    set status = 'accepted', resolved_at = now()
    where id = req_id and booking_id = p_booking_id and status = 'pending';
    if not found then
      raise exception using errcode = 'AR004', message = 'reschedule_not_possible: request is no longer pending';
    end if;
  else
    -- an instant move supersedes anything still open on this lesson
    update reschedule_requests
    set status = 'cancelled', resolved_at = now()
    where booking_id = p_booking_id and status = 'pending';

    insert into reschedule_requests
      (booking_id, requested_by, requester_id, old_date, old_time, new_date, new_time, status, resolved_at)
    values
      (p_booking_id, p_requested_by, p_requester_id, b.lesson_date, b.lesson_time, p_new_date, p_new_time, 'accepted', now())
    returning id into req_id;
  end if;

  -- reminder_sent reset: the "starts soon" email has to go out again for
  -- the new time
  update bookings
  set lesson_date = p_new_date, lesson_time = p_new_time, reminder_sent = false
  where id = p_booking_id;

  return req_id;
end;
$$;

revoke all on function public.apply_booking_reschedule(uuid, date, text, uuid, text, uuid) from public, anon, authenticated;

-- a lesson that gets cancelled (by anyone, any path) closes its open request
create or replace function public.close_reschedule_requests_on_cancel()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update reschedule_requests
  set status = 'cancelled', resolved_at = now()
  where booking_id = new.id and status = 'pending';
  return new;
end;
$$;

drop trigger if exists bookings_close_reschedule_requests on bookings;
create trigger bookings_close_reschedule_requests
  after update of status on bookings
  for each row
  when (old.status is distinct from 'cancelled' and new.status = 'cancelled')
  execute procedure public.close_reschedule_requests_on_cancel();

-- ---------------------------------------------------------------------
-- TEACHER CANCELLATION CAP
-- ---------------------------------------------------------------------

create or replace function public.enforce_teacher_monthly_cancel_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  monthly_limit constant int := 3;
  tz text := coalesce(new.teacher_timezone, 'Europe/Istanbul');
  month_start timestamptz;
  used int;
begin
  -- migration_112.sql: an unblock within 30 days counting earlier block
  -- cancellations after the fact (count_block_cancellations_on_unblock) -
  -- those already happened
  if coalesce(current_setting('armus.cancel_recount', true), '') = 'on' then
    return new;
  end if;

  -- one teacher's cancellations are counted one at a time, so two
  -- racing cancels can't both slip in as the 3rd
  perform pg_advisory_xact_lock(hashtext('teacher_cancel:' || new.teacher_id));

  month_start := date_trunc('month', now() at time zone tz) at time zone tz;

  -- migration_112.sql: a cancellation less than 12 hours before the
  -- lesson weighs 2
  select coalesce(sum(cancel_weight), 0) into used
  from bookings
  where teacher_id = new.teacher_id
    and counts_as_teacher_cancel
    and cancelled_at >= month_start
    and id <> new.id;

  if used + coalesce(new.cancel_weight, 1) > monthly_limit then
    raise exception using errcode = 'AR003', message = 'teacher_cancel_limit: bu ay en fazla 3 ders iptal edebilirsin';
  end if;

  return new;
end;
$$;

drop trigger if exists bookings_enforce_teacher_cancel_limit on bookings;
create trigger bookings_enforce_teacher_cancel_limit
  before update of counts_as_teacher_cancel on bookings
  for each row
  when (new.counts_as_teacher_cancel and not old.counts_as_teacher_cancel)
  execute procedure public.enforce_teacher_monthly_cancel_limit();

-- === LESSON RULES (migration_112.sql) ================================
-- The lesson-rules batch: presence in the class room, technical-problem
-- and late reports, false-report strikes, a ban suggestion after 3
-- no-shows in 30 days, reschedule/proposal limits, weighted teacher
-- cancellations, teacher reports, chargebacks, fraud flags, banned
-- students losing everything, credit expiry, package withdrawal, refunds
-- for stuck lesson credits, daylight-saving notices. Emails go through
-- the policy-notices Edge Function. See migration_112.sql's header.

-- --- sending to policy-notices ---

create or replace function public.notify_policy(p_body jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform net.http_post(
    url := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/functions/v1/policy-notices',
    headers := public.armus_trigger_headers(),
    body := p_body
  );
end;
$$;

revoke all on function public.notify_policy(jsonb) from public, anon, authenticated;

-- a user can't clear their own lock or "ban suggested" flag
create or replace function public.enforce_policy_columns_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null
     or public.is_admin()
     or coalesce(current_setting('armus.attendance_system_update', true), '') = 'on' then
    return new;
  end if;

  if new.ban_suggested_at is distinct from old.ban_suggested_at
     or new.account_locked is distinct from old.account_locked
     or new.account_locked_reason is distinct from old.account_locked_reason
     or new.account_locked_at is distinct from old.account_locked_at then
    raise exception 'policy_lock: these fields can only be changed by an admin';
  end if;

  -- migration_124.sql: set once at signup (handle_new_user) and never
  -- written again by the site or the app. A copied referral_code could
  -- take a friend's sign-up (and the free lesson) from the code's real
  -- owner; a created_at moved back skipped the email-code gate, which
  -- only applies to accounts created from 29 Sep 2026 on.
  if new.referral_code is distinct from old.referral_code
     or new.created_at is distinct from old.created_at then
    raise exception 'identity_lock: referral_code and created_at cannot be changed';
  end if;

  return new;
end;
$$;

drop trigger if exists profiles_enforce_policy_columns_lock on profiles;
create trigger profiles_enforce_policy_columns_lock
  before update on profiles
  for each row execute procedure public.enforce_policy_columns_lock();

-- --- lesson presence ---

create table if not exists lesson_presence (
  booking_id uuid not null references bookings(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  role text not null check (role in ('student', 'teacher')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  seconds_present integer not null default 0,
  primary key (booking_id, user_id)
);

alter table lesson_presence enable row level security;

drop policy if exists "lesson_presence_select_participant_or_admin" on lesson_presence;
create policy "lesson_presence_select_participant_or_admin"
  on lesson_presence for select
  using (
    public.is_admin()
    or exists (
      select 1 from bookings b
      where b.id = booking_id
        and (b.student_id = auth.uid() or b.teacher_id = auth.uid()::text)
    )
  );

-- Called about once a minute by whoever is in the class room. Only the
-- lesson's own student/teacher, only from 15 minutes before the start to
-- 20 minutes after the end. A gap of more than 90 seconds between two
-- calls isn't counted as time present.
create or replace function public.lesson_heartbeat(p_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  b record;
  me uuid := auth.uid();
  my_role text;
  starts timestamptz;
begin
  if me is null then
    return;
  end if;

  select id, student_id, teacher_id, status, lesson_date, lesson_time, teacher_timezone
  into b from bookings where id = p_booking_id;
  if not found or b.status <> 'confirmed' then
    return;
  end if;

  if b.student_id = me then
    my_role := 'student';
  elsif b.teacher_id = me::text then
    my_role := 'teacher';
  else
    return;
  end if;

  starts := (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone;
  if now() < starts - interval '15 minutes' or now() > starts + interval '70 minutes' then
    return;
  end if;

  insert into lesson_presence (booking_id, user_id, role)
  values (b.id, me, my_role)
  on conflict (booking_id, user_id) do update
    set seconds_present = lesson_presence.seconds_present
          + least(greatest(extract(epoch from now() - lesson_presence.last_seen_at), 0), 90)::integer,
        last_seen_at = now();
end;
$$;

revoke all on function public.lesson_heartbeat(uuid) from public, anon;
grant execute on function public.lesson_heartbeat(uuid) to authenticated;

-- --- technical problems ---

-- a technical problem on the teacher's side cut the lesson short: back
-- to the student, out of the teacher's pay, no penalty
create or replace function public.refund_technical_issue_lesson(p_booking_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update bookings
  set status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin', technical_issue = true
  where id = p_booking_id and status = 'confirmed';

  if not found then
    return false;
  end if;

  perform public.refund_booking_to_credit(p_booking_id);
  return true;
end;
$$;

revoke all on function public.refund_technical_issue_lesson(uuid) from public, anon, authenticated;

create or replace function public.count_block_cancellations_on_unblock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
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

drop trigger if exists blocked_students_recount_on_unblock on blocked_students;
create trigger blocked_students_recount_on_unblock
  after delete on blocked_students
  for each row execute procedure public.count_block_cancellations_on_unblock();

-- --- reschedule limits ---

create or replace function public.enforce_reschedule_limits()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  if new.requested_by = 'student' then
    select count(*) into n from reschedule_requests
    where booking_id = new.booking_id and requested_by = 'student' and status = 'accepted';
    if n >= 2 then
      raise exception using errcode = 'AR006', message = 'reschedule_limit: bir ders en fazla 2 kez taşınabilir';
    end if;
  else
    select count(*) into n from reschedule_requests
    where booking_id = new.booking_id and requested_by = 'teacher';
    if n >= 2 then
      raise exception using errcode = 'AR006', message = 'proposal_limit: bir ders için en fazla 2 yeni saat önerilebilir';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists reschedule_requests_enforce_limits on reschedule_requests;
create trigger reschedule_requests_enforce_limits
  before insert on reschedule_requests
  for each row execute procedure public.enforce_reschedule_limits();

-- --- teacher reports ---

create table if not exists teacher_reports (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references profiles(id) on delete cascade,
  reporter_id uuid not null references profiles(id) on delete cascade,
  booking_id uuid references bookings(id) on delete set null,
  reason text not null check (reason in ('harassment', 'inappropriate', 'payment_bypass', 'scam', 'unprofessional', 'other')),
  note text check (note is null or char_length(note) <= 2000),
  status text not null default 'open' check (status in ('open', 'resolved')),
  admin_note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references profiles(id) on delete set null
);

create index if not exists teacher_reports_teacher_id_idx on teacher_reports(teacher_id);
-- one open report per student per teacher
create unique index if not exists teacher_reports_one_open
  on teacher_reports(teacher_id, reporter_id) where status = 'open';

alter table teacher_reports enable row level security;

drop policy if exists "teacher_reports_select_own_or_admin" on teacher_reports;
create policy "teacher_reports_select_own_or_admin"
  on teacher_reports for select
  using (auth.uid() = reporter_id or public.is_admin());

-- only someone who actually had a lesson or a conversation with them
drop policy if exists "teacher_reports_insert_own" on teacher_reports;
create policy "teacher_reports_insert_own"
  on teacher_reports for insert
  with check (
    auth.uid() = reporter_id
    and status = 'open'
    and admin_note is null
    and resolved_at is null
    and resolved_by is null
    and (
      exists (
        select 1 from bookings b
        where b.student_id = auth.uid() and b.teacher_id = teacher_reports.teacher_id::text
          and (booking_id is null or b.id = booking_id)
      )
      or (
        booking_id is null
        and exists (
          select 1 from conversations c
          where c.student_id = auth.uid() and c.teacher_id = teacher_reports.teacher_id
        )
      )
    )
  );

drop policy if exists "teacher_reports_update_admin" on teacher_reports;
create policy "teacher_reports_update_admin"
  on teacher_reports for update
  using (public.is_admin())
  with check (public.is_admin());

-- --- banned or locked students can't book ---

create or replace function public.enforce_student_can_book()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from profiles p
    where p.id = new.student_id
      and (coalesce(p.is_banned, false) or coalesce(p.account_locked, false))
  ) then
    raise exception using errcode = 'AR007', message = 'student_locked: bu hesap ders alamaz';
  end if;
  return new;
end;
$$;

drop trigger if exists bookings_enforce_student_can_book on bookings;
create trigger bookings_enforce_student_can_book
  before insert on bookings
  for each row execute procedure public.enforce_student_can_book();

-- --- a banned student loses everything ---

create or replace function public.forfeit_banned_student()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  b record;
  cancelled_ids uuid[] := '{}';
  forfeited integer;
begin
  for b in
    update bookings
    set status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin'
    where student_id = new.id
      and status = 'confirmed'
      and ((lesson_date + lesson_time::time) at time zone teacher_timezone) > now()
    returning id
  loop
    cancelled_ids := cancelled_ids || b.id;
  end loop;

  update lesson_credits
  set status = 'forfeited'
  where student_id = new.id and status in ('available', 'reserved');
  get diagnostics forfeited = row_count;

  perform public.notify_policy(jsonb_build_object(
    'type', 'student_banned',
    'student_id', new.id,
    'booking_ids', to_jsonb(cancelled_ids),
    'forfeited_credits', forfeited
  ));

  return new;
end;
$$;

drop trigger if exists profiles_forfeit_on_student_ban on profiles;
create trigger profiles_forfeit_on_student_ban
  after update on profiles
  for each row
  when (coalesce(old.is_banned, false) = false and new.is_banned = true and new.role = 'student')
  execute procedure public.forfeit_banned_student();

-- --- chargebacks ---

-- pending_payments has no client policies; the admin panel goes through
-- these (admin only).

create or replace function public.admin_find_payments(p_query text)
returns table (
  id uuid, type text, status text, price numeric, refunded_amount numeric, created_at timestamptz,
  student_id uuid, student_name text, student_email text, teacher_id text, teacher_name text,
  booking_id uuid, lesson_date date, lesson_time text, iyzico_payment_id text, card_fingerprint text,
  chargeback_at timestamptz, chargeback_note text, chargeback_outcome text
)
language plpgsql
stable
security definer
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
         p.student_id, s.name, s.email, p.teacher_id, p.teacher_name,
         b.id, b.lesson_date, b.lesson_time, p.iyzico_payment_id, p.card_fingerprint,
         p.chargeback_at, p.chargeback_note, p.chargeback_outcome
  from pending_payments p
  left join profiles s on s.id = p.student_id
  left join bookings b on b.id = p.booking_id
  where p.status = 'succeeded'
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

revoke all on function public.admin_find_payments(text) from public, anon;
grant execute on function public.admin_find_payments(text) to authenticated;

-- the lessons a payment paid for: its own booking, or every lesson booked
-- with one of its package's credits
create or replace function public.bookings_paid_by(p_payment_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select booking_id from pending_payments where id = p_payment_id and booking_id is not null
  union
  select used_booking_id from lesson_credits where pending_payment_id = p_payment_id and used_booking_id is not null;
$$;

revoke all on function public.bookings_paid_by(uuid) from public, anon, authenticated;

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
  where id = p_payment_id and status = 'succeeded'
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

revoke all on function public.admin_record_chargeback(uuid, text) from public, anon;
grant execute on function public.admin_record_chargeback(uuid, text) to authenticated;

-- won: the teacher is paid, the account opens again (unless another
-- chargeback is still open). lost: the money went back to the card - the
-- teacher isn't paid for those lessons, unused package lessons are gone,
-- the account stays locked.
create or replace function public.admin_resolve_chargeback(p_payment_id uuid, p_outcome text)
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
  if p_outcome not in ('won', 'lost') then
    raise exception 'outcome must be won or lost';
  end if;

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

    if not exists (
      select 1 from pending_payments
      where student_id = p.student_id and chargeback_at is not null and chargeback_outcome is null
    ) then
      update profiles
      set account_locked = false, account_locked_reason = null, account_locked_at = null
      where id = p.student_id and account_locked_reason = 'chargeback';
    end if;
  else
    update lesson_credits set status = 'forfeited'
    where pending_payment_id = p.id and status in ('available', 'reserved');
  end if;
end;
$$;

revoke all on function public.admin_resolve_chargeback(uuid, text) from public, anon;
grant execute on function public.admin_resolve_chargeback(uuid, text) to authenticated;

-- what the admin sends iyzico: the payment, the lessons it paid for, who
-- was in each lesson and for how long, any report, the review
create or replace function public.admin_chargeback_evidence(p_payment_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  result jsonb;
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  select jsonb_build_object(
    'payment', to_jsonb(p) - 'iyzico_token',
    'student', (select jsonb_build_object('id', s.id, 'name', s.name, 'email', s.email, 'created_at', s.created_at) from profiles s where s.id = p.student_id),
    'lessons', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', b.id, 'type', b.type, 'date', b.lesson_date, 'time', b.lesson_time, 'timezone', b.teacher_timezone,
        'status', b.status, 'price', b.price, 'teacher_name', b.teacher_name,
        'presence', coalesce((
          select jsonb_agg(jsonb_build_object('role', lp.role, 'first_seen_at', lp.first_seen_at, 'last_seen_at', lp.last_seen_at, 'minutes', round(lp.seconds_present / 60.0)))
          from lesson_presence lp where lp.booking_id = b.id
        ), '[]'::jsonb),
        'report', (select jsonb_build_object('type', r.type, 'status', r.status, 'created_at', r.created_at) from attendance_reports r where r.booking_id = b.id),
        'review', (select jsonb_build_object('stars', rv.stars, 'comment', rv.comment, 'created_at', rv.created_at) from reviews rv where rv.booking_id = b.id)
      ) order by b.lesson_date, b.lesson_time)
      from bookings b where b.id in (select public.bookings_paid_by(p.id))
    ), '[]'::jsonb),
    'messages_between', (
      select count(*) from messages m
      join conversations c on c.id = m.conversation_id
      where c.student_id = p.student_id and c.teacher_id::text = p.teacher_id
    )
  ) into result
  from pending_payments p
  where p.id = p_payment_id;

  return result;
end;
$$;

revoke all on function public.admin_chargeback_evidence(uuid) from public, anon;
grant execute on function public.admin_chargeback_evidence(uuid) to authenticated;

-- --- sign-ins and fraud flags ---

create table if not exists sign_in_events (
  id bigserial primary key,
  user_id uuid not null references profiles(id) on delete cascade,
  ip text not null,
  user_agent text,
  created_at timestamptz not null default now()
);

create index if not exists sign_in_events_user_id_idx on sign_in_events(user_id);
create index if not exists sign_in_events_ip_idx on sign_in_events(ip);

alter table sign_in_events enable row level security;

drop policy if exists "sign_in_events_select_admin" on sign_in_events;
create policy "sign_in_events_select_admin"
  on sign_in_events for select
  using (public.is_admin());

create index if not exists pending_payments_card_fingerprint_idx on pending_payments(card_fingerprint);

-- A teacher and a student of theirs signing in (or paying) from the same
-- IP, and one card paying for two or more student accounts that booked
-- the same teacher - reasons to look, not proof.
create or replace function public.admin_fraud_flags()
returns table (teacher_id uuid, teacher_name text, student_id uuid, student_name text, reason text, detail text, last_seen timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  return query
  with pairs as (
    select distinct b.student_id as s_id, b.teacher_id::uuid as t_id
    from bookings b
    where b.teacher_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  same_ip as (
    select pr.t_id, pr.s_id, se.ip, max(greatest(se.created_at, te.created_at)) as seen
    from pairs pr
    join sign_in_events te on te.user_id = pr.t_id
    join sign_in_events se on se.user_id = pr.s_id and se.ip = te.ip
    group by pr.t_id, pr.s_id, se.ip
    union all
    select pr.t_id, pr.s_id, pp.client_ip, max(pp.created_at)
    from pairs pr
    join pending_payments pp on pp.student_id = pr.s_id and pp.client_ip is not null
    join sign_in_events te on te.user_id = pr.t_id and te.ip = pp.client_ip
    group by pr.t_id, pr.s_id, pp.client_ip
  ),
  cards as (
    select pr.t_id, pp.card_fingerprint as card, pp.student_id as s_id, max(pp.created_at) as seen
    from pending_payments pp
    join pairs pr on pr.s_id = pp.student_id
    where pp.card_fingerprint is not null and pp.status = 'succeeded'
    group by pr.t_id, pp.card_fingerprint, pp.student_id
  ),
  shared_cards as (
    select c.t_id, c.s_id, c.card, c.seen,
           count(*) over (partition by c.t_id, c.card) as accounts
    from cards c
  )
  select x.t_id, t.name, x.s_id, s.name, x.reason, x.detail, x.seen
  from (
    select si.t_id, si.s_id, 'same_ip'::text as reason, 'IP ' || si.ip as detail, max(si.seen) as seen
    from same_ip si
    group by si.t_id, si.s_id, si.ip
    union all
    select sc.t_id, sc.s_id, 'shared_card', 'Kart ' || sc.card || ' · ' || sc.accounts || ' hesap', sc.seen
    from shared_cards sc
    where sc.accounts >= 2
  ) x
  left join profiles t on t.id = x.t_id
  left join profiles s on s.id = x.s_id
  order by x.seen desc
  limit 300;
end;
$$;

revoke all on function public.admin_fraud_flags() from public, anon;
grant execute on function public.admin_fraud_flags() to authenticated;

-- --- lesson credit expiry ---

create or replace function public.set_lesson_credit_expiry()
returns trigger
language plpgsql
as $$
begin
  if new.expires_at is null then
    new.expires_at := now() + interval '6 months';
  end if;
  return new;
end;
$$;

drop trigger if exists lesson_credits_set_expiry on lesson_credits;
create trigger lesson_credits_set_expiry
  before insert on lesson_credits
  for each row execute procedure public.set_lesson_credit_expiry();

-- a credit is "stuck" when its (real) teacher can't teach this student
-- anymore: gone, banned, no longer approved, or blocking them
create or replace function public.lesson_credit_is_stuck(p_student_id uuid, p_teacher_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_teacher_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (
      not exists (select 1 from profiles t where t.id::text = p_teacher_id)
      or exists (
        select 1 from profiles t
        where t.id::text = p_teacher_id
          and (coalesce(t.is_banned, false) or coalesce(t.status, '') <> 'approved')
      )
      or exists (
        select 1 from blocked_students bs
        where bs.teacher_id::text = p_teacher_id and bs.student_id = p_student_id
      )
    );
$$;

revoke all on function public.lesson_credit_is_stuck(uuid, text) from public, anon, authenticated;

create or replace function public.expire_lesson_credits()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  update lesson_credits c
  set status = 'expired'
  where c.status = 'available'
    and c.expires_at <= now()
    and not public.lesson_credit_is_stuck(c.student_id, c.teacher_id);
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.expire_lesson_credits() from public, anon, authenticated;

-- --- stuck lesson credits: refund after 30 days ---

-- Package lessons have their own refund/transfer (migration_110.sql). A
-- credit that came back from a paid lesson, stuck with a teacher who can't
-- teach the student anymore, can go back to the card 30 days after it
-- got stuck (until then it still works for a trial with another teacher).

create or replace function public.stranded_lesson_credits(p_student_id uuid, p_teacher_id text default null)
returns table (credit_id uuid, teacher_id text, teacher_name text, value numeric, pending_payment_id uuid, stuck_since timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select c.id, c.teacher_id, c.teacher_name, c.value, c.pending_payment_id,
         greatest(c.created_at, coalesce(bs.blocked_at, t.banned_at, c.created_at))
  from lesson_credits c
  left join profiles t on t.id::text = c.teacher_id
  left join blocked_students bs on bs.teacher_id::text = c.teacher_id and bs.student_id = c.student_id
  where c.student_id = p_student_id
    and c.status = 'available'
    and c.source in ('refund', 'payment_issue')
    and (p_teacher_id is null or c.teacher_id = p_teacher_id)
    and public.lesson_credit_is_stuck(c.student_id, c.teacher_id);
$$;

revoke all on function public.stranded_lesson_credits(uuid, text) from public, anon, authenticated;

-- what my-lessons.html shows: one row per teacher
create or replace function public.my_stranded_lesson_credits()
returns table (teacher_id text, teacher_name text, lessons integer, total_value numeric, refundable_from timestamptz, refundable boolean)
language sql
stable
security definer
set search_path = public
as $$
  select c.teacher_id,
         max(c.teacher_name),
         count(*)::integer,
         coalesce(sum(c.value), 0),
         min(c.stuck_since) + interval '30 days',
         bool_and(c.value is not null and p.iyzico_payment_transaction_id is not null and p.type in ('lesson', 'trial'))
  from public.stranded_lesson_credits(auth.uid()) c
  left join pending_payments p on p.id = c.pending_payment_id
  group by c.teacher_id;
$$;

revoke all on function public.my_stranded_lesson_credits() from public, anon;
grant execute on function public.my_stranded_lesson_credits() to authenticated;

-- --- package withdrawal (14 days, nothing used) ---

create or replace function public.my_withdrawable_packages()
returns table (payment_id uuid, teacher_id text, teacher_name text, lessons integer, price numeric, paid_at timestamptz, withdraw_until timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.teacher_id, p.teacher_name, p.quantity, p.price, p.created_at, p.created_at + interval '14 days'
  from pending_payments p
  where p.student_id = auth.uid()
    and p.type = 'package'
    and p.status = 'succeeded'
    and p.created_at > now() - interval '14 days'
    and coalesce(p.refunded_amount, 0) = 0
    and p.chargeback_at is null
    and p.iyzico_payment_transaction_id is not null
    and (select count(*) from lesson_credits c where c.pending_payment_id = p.id) = p.quantity
    and not exists (
      select 1 from lesson_credits c
      where c.pending_payment_id = p.id and c.status <> 'available'
    );
$$;

revoke all on function public.my_withdrawable_packages() from public, anon;
grant execute on function public.my_withdrawable_packages() to authenticated;

-- --- daily job ---

-- 09:17 Istanbul: expire credits, drop sign-ins older than 90 days, then
-- policy-notices sends the expiry reminders and daylight-saving notices.

select cron.schedule(
  'armus-daily-policies',
  '17 6 * * *',
  $$
  select public.expire_lesson_credits();
  delete from sign_in_events where created_at < now() - interval '90 days';
  select public.notify_policy('{"type": "daily"}'::jsonb);
  $$
);

-- === GROWTH METRICS (migration_113.sql) ==============================
-- The admin panel's "Büyüme" numbers: trial conversion, the month-after
-- retention of students who started regular lessons, and cost per new
-- paying student (ad spend entered per month in marketing_spend).

-- --- ad spend
create table if not exists public.marketing_spend (
  month date primary key check (month = date_trunc('month', month)::date),
  amount numeric not null check (amount >= 0),
  note text,
  updated_at timestamptz not null default now()
);

alter table public.marketing_spend enable row level security;

drop policy if exists marketing_spend_admin_select on public.marketing_spend;
create policy marketing_spend_admin_select on public.marketing_spend
  for select using (public.is_admin());

-- Written only through admin_set_marketing_spend below.

create or replace function public.admin_set_marketing_spend(p_month date, p_amount numeric, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  m date := date_trunc('month', p_month)::date;
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;
  if p_month is null then
    raise exception 'month required';
  end if;

  -- an empty amount clears the month
  if p_amount is null then
    delete from marketing_spend where month = m;
    return;
  end if;
  if p_amount < 0 then
    raise exception 'amount must be >= 0';
  end if;

  insert into marketing_spend (month, amount, note, updated_at)
  values (m, p_amount, nullif(trim(coalesce(p_note, '')), ''), now())
  on conflict (month) do update
    set amount = excluded.amount, note = excluded.note, updated_at = now();
end;
$$;

revoke all on function public.admin_set_marketing_spend(date, numeric, text) from public, anon;
grant execute on function public.admin_set_marketing_spend(date, numeric, text) to authenticated;

-- --- metrics

-- One row per month (oldest first, the current month last):
--   signups         students who registered that month
--   trials          trial lessons held that month (one per student-teacher
--                   pair; confirmed and already over)
--   converted_same  ... whose student went on with THAT teacher: a regular
--                   lesson (not cancelled, or cancelled late and paid) or
--                   a package - the same rule as armusTrialCountsAsEarned
--                   (bookings.js), which decides whether the trial fee goes
--                   to the teacher
--   converted_any   ... whose student went on with any teacher
--   cohort          students whose FIRST regular lesson was held that month
--   retained        ... who also have a regular lesson (held, upcoming or
--                   paid late cancel) in the following month
--   cohort_complete whether that following month is over (if not,
--                   `retained` can still grow)
--   new_paying      students whose first card payment was that month
--   cash_in         card payments that month, minus what was refunded
--   spend           ad spend entered for that month (null = not entered)
--   level_tests     finished level tests (migration_114.sql)
--   level_test_accounts ... of them now on an account
-- plus totals over the months shown, and all-time paying students with
-- their average net card payment.

create or replace function public.admin_growth_metrics(p_months integer default 6)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  n integer := least(greatest(coalesce(p_months, 6), 1), 24);
  this_month date := date_trunc('month', now() at time zone 'Europe/Istanbul')::date;
  first_month date := (date_trunc('month', now() at time zone 'Europe/Istanbul') - make_interval(months => n - 1))::date;
  result jsonb;
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  with months as (
    select m::date as month,
           ((m::date)::timestamp at time zone 'Europe/Istanbul') as m_start,
           (((m + interval '1 month')::date)::timestamp at time zone 'Europe/Istanbul') as m_end,
           (((m + interval '2 month')::date)::timestamp at time zone 'Europe/Istanbul') as next_end
    from generate_series(first_month::timestamp, this_month::timestamp, interval '1 month') as m
  ),
  lessons as (
    select b.*,
           (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone as starts_at
    from bookings b
  ),
  trials as (
    -- the first held trial of each student-teacher pair
    select distinct on (l.student_id, l.teacher_id)
           l.student_id, l.teacher_id, l.starts_at
    from lessons l
    where l.type = 'trial'
      and l.status = 'confirmed'
      and l.starts_at + interval '50 minutes' <= now()
    order by l.student_id, l.teacher_id, l.starts_at
  ),
  trial_outcomes as (
    select t.*,
           (
             exists (
               select 1 from bookings b
               where b.student_id = t.student_id and b.teacher_id = t.teacher_id
                 and b.type = 'lesson' and (b.status <> 'cancelled' or b.late_cancel)
             )
             or exists (
               select 1 from lesson_credits c
               where c.student_id = t.student_id and c.teacher_id = t.teacher_id
                 and (c.source = 'package' or (c.source is null and c.source_booking_id is null))
                 and c.status <> 'refunded'
             )
           ) as went_on_same,
           (
             exists (
               select 1 from bookings b
               where b.student_id = t.student_id
                 and b.type = 'lesson' and (b.status <> 'cancelled' or b.late_cancel)
             )
             or exists (
               select 1 from lesson_credits c
               where c.student_id = t.student_id
                 and (c.source = 'package' or (c.source is null and c.source_booking_id is null))
                 and c.status <> 'refunded'
             )
           ) as went_on_any
    from trials t
  ),
  first_regular as (
    select l.student_id, min(l.starts_at) as first_at
    from lessons l
    where l.type = 'lesson'
      and l.status = 'confirmed'
      and l.starts_at + interval '50 minutes' <= now()
    group by l.student_id
  ),
  paid as (
    select p.student_id, p.created_at,
           p.price - coalesce(p.refunded_amount, 0) as net
    from pending_payments p
    where p.status in ('succeeded', 'paid_no_booking', 'slot_taken', 'time_passed')
  ),
  first_paid as (
    select student_id, min(created_at) as first_at from paid group by student_id
  ),
  per_month as (
    select
      mo.month,
      (select count(*) from profiles pr
        where pr.role = 'student' and pr.created_at >= mo.m_start and pr.created_at < mo.m_end) as signups,
      (select count(*) from trial_outcomes o where o.starts_at >= mo.m_start and o.starts_at < mo.m_end) as trials,
      (select count(*) from trial_outcomes o where o.starts_at >= mo.m_start and o.starts_at < mo.m_end and o.went_on_same) as converted_same,
      (select count(*) from trial_outcomes o where o.starts_at >= mo.m_start and o.starts_at < mo.m_end and o.went_on_any) as converted_any,
      (select count(*) from first_regular f where f.first_at >= mo.m_start and f.first_at < mo.m_end) as cohort,
      (select count(*) from first_regular f
        where f.first_at >= mo.m_start and f.first_at < mo.m_end
          and exists (
            select 1 from lessons l
            where l.student_id = f.student_id and l.type = 'lesson'
              and (l.status = 'confirmed' or l.late_cancel)
              and l.starts_at >= mo.m_end and l.starts_at < mo.next_end
          )) as retained,
      (now() >= mo.next_end) as cohort_complete,
      (select count(*) from first_paid fp where fp.first_at >= mo.m_start and fp.first_at < mo.m_end) as new_paying,
      (select coalesce(sum(pd.net), 0) from paid pd where pd.created_at >= mo.m_start and pd.created_at < mo.m_end) as cash_in,
      (select ms.amount from marketing_spend ms where ms.month = mo.month) as spend,
      (select ms.note from marketing_spend ms where ms.month = mo.month) as spend_note,
      (select count(*) from level_test_results lt where lt.created_at >= mo.m_start and lt.created_at < mo.m_end) as level_tests,
      (select count(*) from level_test_results lt where lt.created_at >= mo.m_start and lt.created_at < mo.m_end and lt.user_id is not null) as level_test_accounts
    from months mo
  )
  select jsonb_build_object(
    'generated_at', now(),
    'months', coalesce((select jsonb_agg(to_jsonb(pm) order by pm.month) from per_month pm), '[]'::jsonb),
    'totals', (
      select jsonb_build_object(
        'signups', coalesce(sum(signups), 0),
        'trials', coalesce(sum(trials), 0),
        'converted_same', coalesce(sum(converted_same), 0),
        'converted_any', coalesce(sum(converted_any), 0),
        -- retention only over months whose following month is over
        'cohort', coalesce(sum(cohort) filter (where cohort_complete), 0),
        'retained', coalesce(sum(retained) filter (where cohort_complete), 0),
        'new_paying', coalesce(sum(new_paying), 0),
        'cash_in', coalesce(sum(cash_in), 0),
        -- cost per paying student only over months with spend entered
        'spend', coalesce(sum(spend), 0),
        'new_paying_with_spend', coalesce(sum(new_paying) filter (where spend is not null), 0),
        'level_tests', coalesce(sum(level_tests), 0),
        'level_test_accounts', coalesce(sum(level_test_accounts), 0)
      )
      from per_month
    ),
    'paying_students', (select count(*) from first_paid),
    'avg_paid_per_student', (
      select case when count(distinct student_id) = 0 then null
                  else round(sum(net) / count(distinct student_id), 2) end
      from paid
    )
  )
  into result;

  return result;
end;
$$;

revoke all on function public.admin_growth_metrics(integer) from public, anon;
grant execute on function public.admin_growth_metrics(integer) to authenticated;

-- === LEVEL TEST (migration_114.sql) ==================================
-- The free level test (seviye-testi.html): finished tests, signed in or
-- not; a signed-out test is attached to the account made right after
-- (claim_level_test, from auth.js). Scored in the page.

-- (the table itself is declared above, before the masked_reviews view that
-- reads it)

drop policy if exists level_test_results_select_own on public.level_test_results;
create policy level_test_results_select_own on public.level_test_results
  for select using (user_id = auth.uid() or public.is_admin());

-- Written only through the two functions below.

create or replace function public.submit_level_test(
  p_level text, p_goal text, p_grammar integer, p_vocabulary integer, p_reading integer,
  p_correct integer, p_skipped integer, p_duration_seconds integer
)
returns table (id uuid, claim_token uuid)
language plpgsql
security definer
set search_path = public
as $$
begin
  -- the page is public, so keep a flood of fake results out of the numbers
  if (select count(*) from level_test_results r where r.created_at > now() - interval '1 minute') >= 60 then
    raise exception 'too many level tests, try again in a minute';
  end if;

  return query
  insert into level_test_results (user_id, level, goal, grammar, vocabulary, reading, correct, skipped, duration_seconds, claimed_at)
  values (auth.uid(), p_level, nullif(p_goal, ''), p_grammar, p_vocabulary, p_reading, p_correct, p_skipped, p_duration_seconds,
          case when auth.uid() is not null then now() end)
  returning level_test_results.id, level_test_results.claim_token;
end;
$$;

revoke all on function public.submit_level_test(text, text, integer, integer, integer, integer, integer, integer) from public;
grant execute on function public.submit_level_test(text, text, integer, integer, integer, integer, integer, integer) to anon, authenticated;

-- A signed-out test, attached to the account that was just made (or
-- signed into) on the same browser. Only within 7 days, only once.
create or replace function public.claim_level_test(p_id uuid, p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  if auth.uid() is null then
    return false;
  end if;

  update level_test_results
  set user_id = auth.uid(), claimed_at = now()
  where id = p_id
    and claim_token = p_token
    and user_id is null
    and created_at > now() - interval '7 days';
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

revoke all on function public.claim_level_test(uuid, uuid) from public, anon;
grant execute on function public.claim_level_test(uuid, uuid) to authenticated;

-- === FIRST-LESSON QUESTIONS (migration_134.sql) ===================
-- Six yes/no questions after a student's first lesson with a teacher
-- (class.html / my-lessons.html, the app's class screen and Derslerim).
-- A teacher's profile shows only the totals, from 3 answers up.

create table if not exists public.first_lesson_feedback (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references bookings(id) on delete cascade,
  -- text, like bookings.teacher_id: the demo teachers have no account
  teacher_id text not null,
  student_id uuid not null references profiles(id) on delete cascade,
  corrected_mistakes boolean,
  asked_goals boolean,
  taught_new boolean,
  gave_speaking_time boolean,
  fit_level boolean,
  explained_clearly boolean,
  created_at timestamptz not null default now(),
  -- once per student and teacher: only the first lesson is asked about
  unique (student_id, teacher_id),
  -- at least one answer
  check (
    corrected_mistakes is not null or asked_goals is not null or taught_new is not null
    or gave_speaking_time is not null or fit_level is not null or explained_clearly is not null
  )
);

alter table public.first_lesson_feedback enable row level security;

-- the student's own answers (to know they were given) and the admins;
-- nobody else reads a single student's answers - not even the teacher
drop policy if exists "first_lesson_feedback_select_own_or_admin" on public.first_lesson_feedback;
create policy "first_lesson_feedback_select_own_or_admin"
  on public.first_lesson_feedback for select
  using (auth.uid() = student_id or public.is_admin());

-- a student answers only about their own lesson, with the teacher that
-- lesson was with, and only:
--   - once it has started (and not more than 30 days ago),
--   - when it wasn't cancelled, nor reported as a lesson the teacher
--     never came to (a "no show" report that wasn't dismissed),
--   - when it is their first lesson with that teacher (no earlier one
--     that wasn't cancelled).
-- Answers can't be changed or deleted afterwards (no update/delete policy).
drop policy if exists "first_lesson_feedback_insert_own_first_lesson" on public.first_lesson_feedback;
create policy "first_lesson_feedback_insert_own_first_lesson"
  on public.first_lesson_feedback for insert
  with check (
    auth.uid() = student_id
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.teacher_id = first_lesson_feedback.teacher_id
        and b.status <> 'cancelled'
        and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone <= now()
        and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone > now() - interval '30 days'
        and not exists (
          select 1 from attendance_reports r
          where r.booking_id = b.id and r.type = 'no_show' and r.status <> 'dismissed'
        )
        and not exists (
          select 1 from bookings e
          where e.student_id = b.student_id
            and e.teacher_id = b.teacher_id
            and e.id <> b.id
            and e.status <> 'cancelled'
            and (e.lesson_date + e.lesson_time::time) < (b.lesson_date + b.lesson_time::time)
        )
    )
  );

-- The totals for a teacher's profile: for each question, how many said yes
-- and how many answered it, and how many students answered at all. No row
-- until at least 3 students have answered.
create or replace function public.teacher_first_lesson_feedback(p_teacher_id text)
returns table (
  responses integer,
  corrected_mistakes_yes integer, corrected_mistakes_n integer,
  asked_goals_yes integer, asked_goals_n integer,
  taught_new_yes integer, taught_new_n integer,
  gave_speaking_time_yes integer, gave_speaking_time_n integer,
  fit_level_yes integer, fit_level_n integer,
  explained_clearly_yes integer, explained_clearly_n integer
)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(*)::integer,
    count(*) filter (where corrected_mistakes)::integer, count(corrected_mistakes)::integer,
    count(*) filter (where asked_goals)::integer, count(asked_goals)::integer,
    count(*) filter (where taught_new)::integer, count(taught_new)::integer,
    count(*) filter (where gave_speaking_time)::integer, count(gave_speaking_time)::integer,
    count(*) filter (where fit_level)::integer, count(fit_level)::integer,
    count(*) filter (where explained_clearly)::integer, count(explained_clearly)::integer
  from first_lesson_feedback
  where teacher_id = p_teacher_id
  having count(*) >= 3;
$$;

revoke all on function public.teacher_first_lesson_feedback(text) from public;
grant execute on function public.teacher_first_lesson_feedback(text) to anon, authenticated;


-- === SECURITY REVIEW FIXES (migration_142.sql) ==========================
-- Applied on top of everything above (these replace earlier definitions of
-- the same functions, policies and triggers); see migration_142.sql's
-- header for the list.

-- === the public views are read-only (critical) ======================
-- masked_profiles is a plain one-table view, so Postgres lets it be
-- written through - and a view runs with its owner's rights, which skips
-- the profiles table's row-level security. Only SELECT was ever granted
-- on purpose, but Supabase gives anon and authenticated everything on new
-- public objects by default: anyone could have deleted every approved
-- teacher (DELETE /rest/v1/masked_profiles?status=eq.approved) or
-- changed their status, availability and time zone.
revoke insert, update, delete, truncate, references, trigger on public.masked_profiles from public, anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.masked_reviews from public, anon, authenticated;

-- profiles are made by handle_new_user at sign-up and removed with the
-- account (delete-account) - never inserted or deleted by a client.
-- (profiles_insert_own let an account without a profile row insert one
-- with any is_admin / is_owner / status.)
drop policy if exists "profiles_insert_own" on public.profiles;

create or replace function public.profiles_guard_insert_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') and not public.is_admin() then
    raise exception 'profile_write_denied: profiles are created at sign-up and removed with the account';
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists profiles_guard_insert on public.profiles;
create trigger profiles_guard_insert
  before insert on public.profiles
  for each row execute procedure public.profiles_guard_insert_delete();
drop trigger if exists profiles_guard_delete on public.profiles;
create trigger profiles_guard_delete
  before delete on public.profiles
  for each row execute procedure public.profiles_guard_insert_delete();

-- === profile fields a client could misuse ====
-- - photo, intro video and certificate must be files in the user's own
--   folder of ARMUS's storage (not any https host: an approved teacher
--   could swap what an outside URL serves, and every visitor's IP went to
--   that host)
-- - an approved teacher's name is reviewed like the rest of the listing
--   (it went out unreviewed on cards, profiles and new bookings)
-- - languages / weekly_availability / pending_changes keep their shapes
--   (a string where a list belongs broke the marketplace for everyone)
-- - last_active_at can't be set into the future ("online" forever)
-- Checked only when the column changes, so old rows keep working.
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

drop trigger if exists profiles_guard_fields on public.profiles;
create trigger profiles_guard_fields
  before update on public.profiles
  for each row execute procedure public.profiles_guard_fields();

-- === messages: the server sets the times =================
-- created_at / read_at / edited_at came from the client: a backdated
-- created_at slipped past the 120-an-hour limit (one email + push each),
-- a future one kept a message editable forever, and the sender could
-- clear edited_at so the admin never saw the edit history.
create or replace function public.messages_not_deleted_on_insert()
returns trigger
language plpgsql
as $$
begin
  new.deleted_at := null;
  if coalesce(auth.role(), '') in ('anon', 'authenticated') then
    new.created_at := now();
    new.read_at := null;
    new.edited_at := null;
    if not public.is_admin() then
      new.corrected_of_id := null;
    end if;
  end if;
  return new;
end;
$$;

-- === message edits: read_at, edited_at, reply_to_id ==============
-- migration_132.sql's rules, plus: the answered message never changes, only
-- the other person marks a message read (once, never in the future), and
-- edited_at only moves with a real edit.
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

-- === the contact-sharing filter =================================
-- Before a booking, a phone number, an email address or an outside app is
-- refused. It was easy to get round (a PDF named "WhatsApp 0532 …", slashes
-- between digits, fullwidth digits, "İnstagram", zero-width spaces) and it
-- refused ordinary messages ("15.12.2026", "14.00-15.00", "1000-1500 TL",
-- "signal words", "outlook", "sayfa numarası", "e-postamı kontrol ettim").
-- Now the text is normalised first, a phone number is a Turkish mobile
-- number or any run of 10+ digits, and the app names are whole words; the
-- attachment's file name is checked too.
create or replace function public.armus_has_contact_info(p_text text)
returns boolean
language plpgsql
immutable
as $$
declare
  t text := coalesce(p_text, '');
  digits text;
begin
  if t = '' then
    return false;
  end if;
  -- zero-width characters out, fullwidth digits and Turkish i's folded,
  -- a URL's encoded spaces and pluses back to what they were
  t := regexp_replace(t, '[​-‏⁠﻿­]', '', 'g');
  t := translate(t, '０１２３４５６７８９＠', '0123456789@');
  t := translate(t, 'İIı', 'iii');
  t := replace(replace(replace(t, '%20', ' '), '%2B', '+'), '%40', '@');
  t := lower(t);
  -- full dates (15.12.2026, 2026-12-15) aren't phone numbers - a date
  -- range written without spaces looked like a 16-digit number
  t := regexp_replace(t, '(^|[^0-9])[0-9]{1,2}[./-][0-9]{1,2}[./-](19|20)[0-9]{2}(?![0-9])', '\1 ', 'g');
  t := regexp_replace(t, '(^|[^0-9])(19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2}(?![0-9])', '\1 ', 'g');

  -- an email address, written out or spelled ("ali at gmail dot com")
  if t ~ '[a-z0-9._%+-]+\s*(@|\(at\)|\[at\])\s*[a-z0-9.-]+\s*\.\s*[a-z]{2,}'
     or t ~ '\m(gmail|hotmail|outlook|yahoo|yandex|icloud)\s*(\.|dot|nokta)\s*(com|net)\M' then
    return true;
  end if;

  -- a Turkish mobile number, with any separators
  if t ~ '(\+?\s*9\s*0[\s\-./,()]*)?0?[\s\-./,()]*5\d{2}[\s\-./,()]*\d{3}[\s\-./,()]*\d{2}[\s\-./,()]*\d{2}' then
    return true;
  end if;
  -- any other number of 10+ digits (separators allowed between them)
  digits := (regexp_match(t, '(\d[\s\-./,()]{0,2}){9,}\d'))[1];
  if digits is not null then
    return true;
  end if;

  -- outside apps, as whole words; "numaram/numaramı" and "telefonum" (my
  -- number / my phone), not "sayfa numarası"
  -- (the Turkish ı/İ were folded to i above)
  if t ~ '\m(whatsapp|whatsap|watsapp|wp|telegram|instagram|insta|snapchat|viber|skype|discord)\M'
     or t ~ '\m(numaram|numarami|numaramdan|numaramiz|telefonum|telefonumu|telefonumdan)\M' then
    return true;
  end if;

  return false;
end;
$$;

create or replace function public.enforce_no_contact_sharing()
returns trigger
language plpgsql
as $$
declare
  already_booked boolean;
  v_attachment_prefix text;
  v_file_name text;
begin

  -- an edit that leaves the text and the attachment as they were (or
  -- any other update that names those columns) is not checked again
  if tg_op = 'UPDATE'
     and new.body is not distinct from old.body
     and new.attachment_url is not distinct from old.attachment_url then
    return new;
  end if;

  -- an attachment is a file uploaded into this conversation's own folder
  -- of the chat-attachments bucket - never a link to somewhere else
  if new.attachment_url is not null then
    v_attachment_prefix := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/chat-attachments/'
      || new.conversation_id::text || '/';
    if left(new.attachment_url, length(v_attachment_prefix)) <> v_attachment_prefix
       or position('..' in new.attachment_url) > 0 then
      raise exception 'attachment_url_invalid: an attachment must be a file uploaded to this conversation';
    end if;
    v_file_name := substr(new.attachment_url, length(v_attachment_prefix) + 1);
  end if;

  select exists (
    select 1
    from bookings b
    join conversations c on c.id = new.conversation_id
    where b.student_id = c.student_id
      and b.teacher_id = c.teacher_id::text
      and b.status = 'confirmed'
  ) into already_booked;

  if already_booked then
    return new;
  end if;

  if public.armus_has_contact_info(new.body) or public.armus_has_contact_info(v_file_name) then
    raise exception 'contact_sharing_blocked: iletisim bilgisi paylasimi ve platform disi iletisim, resmi bir ders satin alana kadar yasaktir';
  end if;

  return new;
end;
$$;

-- === storage: no swapping a file behind a reviewed or reported URL =========
-- Every client writes a new timestamped path, so
-- nobody needs to overwrite; an approved teacher's reviewed photo, video
-- and certificate, and a sent (maybe reported) chat file, stay as they
-- were. Chat files go only into a conversation of the uploader, named
-- after them.
drop policy if exists "teacher_uploads_update_authenticated" on storage.objects;
drop policy if exists "teacher_uploads_delete_authenticated" on storage.objects;
create policy "teacher_uploads_delete_authenticated"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'teacher-uploads' and auth.uid() = owner
    and not exists (select 1 from public.profiles p where p.id = auth.uid() and p.status = 'approved')
  );

drop policy if exists "chat_attachments_update_authenticated" on storage.objects;
drop policy if exists "chat_attachments_delete_authenticated" on storage.objects;
drop policy if exists "chat_attachments_insert_authenticated" on storage.objects;
create policy "chat_attachments_insert_authenticated"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'chat-attachments'
    and exists (
      select 1 from public.conversations c
      where c.id::text = (storage.foldername(name))[1]
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
    )
    and left(storage.filename(name), 37) = auth.uid()::text || '-'
  );

-- delete-account lists what to remove while the owner still matches
-- (the storage schema isn't reachable through the API from the function)
create or replace function public.list_owned_storage_objects(p_owner uuid)
returns table (bucket_id text, name text)
language sql
stable
security definer
set search_path = public, storage
as $$
  select o.bucket_id, o.name from storage.objects o
  where o.owner = p_owner and o.bucket_id in ('teacher-uploads', 'chat-attachments');
$$;
revoke all on function public.list_owned_storage_objects(uuid) from public, anon, authenticated;

-- === reports and requests can't arrive pre-filled
-- A student's attendance report carried a "teacher explanation" the admin
-- read as the teacher's own words, and a backdated created_at; disputes,
-- withdrawal requests and message reports could arrive with admin notes,
-- a "processed by" admin or already resolved.
create or replace function public.reset_submitted_admin_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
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
    new.admin_notes := null;
    new.resolved_at := null;
    new.created_at := now();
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

drop trigger if exists attendance_reports_reset_admin_fields on public.attendance_reports;
create trigger attendance_reports_reset_admin_fields before insert on public.attendance_reports
  for each row execute procedure public.reset_submitted_admin_fields();
drop trigger if exists disputes_reset_admin_fields on public.disputes;
create trigger disputes_reset_admin_fields before insert on public.disputes
  for each row execute procedure public.reset_submitted_admin_fields();
drop trigger if exists withdrawal_requests_reset_admin_fields on public.withdrawal_requests;
create trigger withdrawal_requests_reset_admin_fields before insert on public.withdrawal_requests
  for each row execute procedure public.reset_submitted_admin_fields();
drop trigger if exists message_reports_reset_admin_fields on public.message_reports;
create trigger message_reports_reset_admin_fields before insert on public.message_reports
  for each row execute procedure public.reset_submitted_admin_fields();

-- the contact form goes through send-contact-email (its own limits);
-- anon could insert straight into the table and skip them
drop policy if exists "contact_messages_insert_anyone" on public.contact_messages;

-- reporting a teacher "from a conversation" needs a real one - with a
-- message from that teacher, not an empty one the reporter opened
drop policy if exists "teacher_reports_insert_own" on public.teacher_reports;
create policy "teacher_reports_insert_own"
  on public.teacher_reports for insert
  with check (
    auth.uid() = reporter_id
    and status = 'open'
    and admin_note is null
    and resolved_at is null
    and resolved_by is null
    and (
      exists (
        select 1 from bookings b
        where b.student_id = auth.uid() and b.teacher_id = teacher_reports.teacher_id::text
          and (booking_id is null or b.id = booking_id)
      )
      or (
        booking_id is null
        and exists (
          select 1 from conversations c
          join messages m on m.conversation_id = c.id and m.sender_id = c.teacher_id
          where c.student_id = auth.uid() and c.teacher_id = teacher_reports.teacher_id
        )
      )
    )
  );

-- === blocks: no rewriting blocked_at =======================
-- A teacher could backdate blocked_at to skip the cancel-cap recount on
-- unblock, or set it far ahead so the student's stuck credits never became
-- refundable. Blocks are added and removed, never edited; blocked_at is
-- the server's.
drop policy if exists "blocked_students_write_own" on public.blocked_students;
drop policy if exists "blocked_students_insert_own" on public.blocked_students;
drop policy if exists "blocked_students_delete_own" on public.blocked_students;
create policy "blocked_students_insert_own"
  on public.blocked_students for insert
  with check (auth.uid() = teacher_id);
create policy "blocked_students_delete_own"
  on public.blocked_students for delete
  using (auth.uid() = teacher_id);

create or replace function public.blocked_students_stamp()
returns trigger
language plpgsql
as $$
begin
  new.blocked_at := now();
  return new;
end;
$$;
drop trigger if exists blocked_students_stamp on public.blocked_students;
create trigger blocked_students_stamp
  before insert on public.blocked_students
  for each row execute procedure public.blocked_students_stamp();

-- === reviews only after the lesson really happened ======
-- The check was the lesson's date only: a lesson later today counted as
-- past, and a review stayed after its lesson was cancelled - one credit,
-- booked and cancelled again and again, wrote any number of reviews about
-- any teacher. Now the lesson must have ended, still be confirmed, have no
-- no-show report against the teacher, and the student mustn't be banned or
-- locked.
drop policy if exists "reviews_insert_own_student" on public.reviews;
create policy "reviews_insert_own_student"
  on public.reviews for insert
  with check (
    auth.uid() = student_id
    and student_name = (select p.name from profiles p where p.id = auth.uid())
    and not exists (
      select 1 from profiles p
      where p.id = auth.uid() and (coalesce(p.is_banned, false) or coalesce(p.account_locked, false))
    )
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.teacher_id = reviews.teacher_id
        and b.status = 'confirmed'
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes) <= now()
        and not exists (
          select 1 from attendance_reports r
          where r.booking_id = b.id and r.type = 'no_show' and r.status <> 'dismissed'
        )
    )
  );

-- reviews on lessons cancelled afterwards (without the late fee) go
create or replace function public.drop_reviews_of_cancelled_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from reviews where booking_id = new.id;
  return new;
end;
$$;
drop trigger if exists bookings_drop_reviews_on_cancel on public.bookings;
create trigger bookings_drop_reviews_on_cancel
  after update of status on public.bookings
  for each row
  when (old.status is distinct from 'cancelled' and new.status = 'cancelled' and not new.late_cancel)
  execute procedure public.drop_reviews_of_cancelled_booking();

-- a banned or locked student files no attendance reports:
-- migration_140.sql's policy plus that check
drop policy if exists "attendance_reports_insert_own_student" on public.attendance_reports;
create policy "attendance_reports_insert_own_student"
  on public.attendance_reports for insert
  with check (
    auth.uid() = student_id
    and status = 'open'
    and not false_report
    and not exists (
      select 1 from profiles p
      where p.id = auth.uid() and (coalesce(p.is_banned, false) or coalesce(p.account_locked, false))
    )
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.status = 'confirmed'
        and b.teacher_id = attendance_reports.teacher_id
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            <= now() - (case when attendance_reports.type = 'no_show' then make_interval(mins => b.duration_minutes / 5) else interval '0' end)
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes) + interval '24 hours' >= now()
    )
  );

-- === helpers that answered for anyone ============
-- "has student S booked teacher T", "has T blocked S" - for any two ids,
-- signed in or not. They answer now only when the caller is one of the two
-- (or an admin, or the server); every policy using them passes the caller.
create or replace function public.teacher_may_contact_student(target_student_id uuid, acting_teacher_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select (auth.uid() is null or auth.uid() in (target_student_id, acting_teacher_id) or public.is_admin())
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
  select (auth.uid() is null or auth.uid() in (p_teacher_id, p_student_id) or public.is_admin())
  and exists (
    select 1 from blocked_students bs
    where bs.teacher_id = p_teacher_id and bs.student_id = p_student_id
  );
$$;

-- a shared invite link no longer turns into an account id for anyone
-- signed out (register.html resolves it right after sign-up, signed in)
revoke execute on function public.resolve_referral_code(text) from public, anon;
grant execute on function public.resolve_referral_code(text) to authenticated;

-- === one teacher, one slot at a time ================
-- Two bookings for overlapping (not identical) times could commit at the
-- same moment. The check now takes a per-teacher lock, and looks two days
-- either side (two bookings stored in far-apart time zones).
create or replace function public.enforce_no_overlapping_bookings()
returns trigger
language plpgsql
as $$
declare
  new_start timestamptz;
  new_end timestamptz;
begin

  if new.status = 'cancelled' then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtext('armus-teacher-slots:' || new.teacher_id));

  new_start := (new.lesson_date + new.lesson_time::time) at time zone new.teacher_timezone;
  new_end := new_start + make_interval(mins => coalesce(new.duration_minutes, 50));

  if exists (
    select 1 from bookings b
    where b.teacher_id = new.teacher_id
      and b.id is distinct from new.id
      and b.status <> 'cancelled'
      and b.lesson_date between new.lesson_date - 2 and new.lesson_date + 2
      and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone < new_end
      and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
          + make_interval(mins => coalesce(b.duration_minutes, 50)) > new_start
  ) then
    raise exception using errcode = 'AR001', message = 'overlapping_booking: bu ogretmenin bu saat araliginda baska bir dersi var';
  end if;

  return new;
end;
$$;

-- === level test and error log floods ============
-- One shared 60-a-minute limit let one script stop everyone's results
-- being saved; the error log's limit was per exact message, so changing
-- one character gave unlimited anonymous rows (and a red status page).
-- Both now count per address too.
alter table public.level_test_results add column if not exists client_ip text;
alter table public.client_errors add column if not exists client_ip text;

create or replace function public.submit_level_test(
  p_level text, p_goal text, p_grammar integer, p_vocabulary integer, p_reading integer,
  p_correct integer, p_skipped integer, p_duration_seconds integer
)
returns table (id uuid, claim_token uuid)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ip text := public.armus_request_ip();
begin
  if v_ip is not null and (select count(*) from level_test_results r
      where r.client_ip = v_ip and r.created_at > now() - interval '10 minutes') >= 10 then
    raise exception 'too many level tests, try again in a few minutes';
  end if;
  if (select count(*) from level_test_results r where r.created_at > now() - interval '1 minute') >= 300 then
    raise exception 'too many level tests, try again in a minute';
  end if;

  return query
  insert into level_test_results (user_id, level, goal, grammar, vocabulary, reading, correct, skipped, duration_seconds, claimed_at, client_ip)
  values (auth.uid(), p_level, nullif(p_goal, ''), p_grammar, p_vocabulary, p_reading, p_correct, p_skipped, p_duration_seconds,
          case when auth.uid() is not null then now() end, v_ip)
  returning level_test_results.id, level_test_results.claim_token;
end;
$$;

-- a result left signed out is claimed only within a day (a shared computer:
-- the next person signing up picked up someone else's level)
create or replace function public.claim_level_test(p_id uuid, p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  if auth.uid() is null then
    return false;
  end if;

  update level_test_results
  set user_id = auth.uid(), claimed_at = now()
  where id = p_id
    and claim_token = p_token
    and user_id is null
    and created_at > now() - interval '1 day';
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

create or replace function public.client_errors_stamp()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.client_ip := public.armus_request_ip();
  new.message := left(new.message, 1000);
  return new;
end;
$$;
drop trigger if exists client_errors_stamp on public.client_errors;
create trigger client_errors_stamp
  before insert on public.client_errors
  for each row execute procedure public.client_errors_stamp();

create or replace function public.client_errors_recent_total()
returns integer
language sql
security definer
stable
set search_path = public
as $$
  select count(*)::int from client_errors
  where created_at > now() - interval '10 minutes'
    and (client_ip is not distinct from public.armus_request_ip());
$$;

drop policy if exists "client_errors_insert_anyone" on public.client_errors;
create policy "client_errors_insert_anyone"
  on public.client_errors for insert
  with check (
    (user_id is null or user_id = auth.uid())
    and public.client_errors_recent_count(message, page_url) < 20
    and public.client_errors_recent_total() < 30
  );

-- === first-lesson answers can't be told apart =============
-- Live totals changed one answer at a time, so a teacher comparing before
-- and after a new student's first lesson learned that student's answers.
-- Totals now count only answers at least a week old, from 5 up.
create or replace function public.teacher_first_lesson_feedback(p_teacher_id text)
returns table (
  responses integer,
  corrected_mistakes_yes integer, corrected_mistakes_n integer,
  asked_goals_yes integer, asked_goals_n integer,
  taught_new_yes integer, taught_new_n integer,
  gave_speaking_time_yes integer, gave_speaking_time_n integer,
  fit_level_yes integer, fit_level_n integer,
  explained_clearly_yes integer, explained_clearly_n integer
)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(*)::integer,
    count(*) filter (where corrected_mistakes)::integer, count(corrected_mistakes)::integer,
    count(*) filter (where asked_goals)::integer, count(asked_goals)::integer,
    count(*) filter (where taught_new)::integer, count(taught_new)::integer,
    count(*) filter (where gave_speaking_time)::integer, count(gave_speaking_time)::integer,
    count(*) filter (where fit_level)::integer, count(fit_level)::integer,
    count(*) filter (where explained_clearly)::integer, count(explained_clearly)::integer
  from first_lesson_feedback
  where teacher_id = p_teacher_id
    and created_at < now() - interval '7 days'
  having count(*) >= 5;
$$;

-- === web push endpoints =========================
-- An endpoint is a real browser push service, at most 10 per person; and a
-- browser that's already subscribed moves to whoever turns notifications
-- on there now (claim_push_subscription), so the previous account's
-- pushes stop reaching it.
create or replace function public.push_subscriptions_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.endpoint !~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)/' then
    raise exception 'push_endpoint_invalid: not a browser push service';
  end if;
  if tg_op = 'INSERT' and (select count(*) from push_subscriptions where user_id = new.user_id) >= 10 then
    delete from push_subscriptions
    where id in (select id from push_subscriptions where user_id = new.user_id order by created_at asc limit 1);
  end if;
  return new;
end;
$$;
drop trigger if exists push_subscriptions_guard on public.push_subscriptions;
create trigger push_subscriptions_guard
  before insert or update of endpoint on public.push_subscriptions
  for each row execute procedure public.push_subscriptions_guard();

create or replace function public.claim_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  insert into push_subscriptions (user_id, endpoint, p256dh, auth)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth;
end;
$$;
revoke all on function public.claim_push_subscription(text, text, text) from public, anon;
grant execute on function public.claim_push_subscription(text, text, text) to authenticated;

-- === reminders per person; a moved lesson gets its time-change notice ======
-- One "sent" flag covered both people, so a failed
-- email to one re-sent to both; moving a lesson never reset the
-- daylight-saving notice.
alter table public.bookings add column if not exists reminder_student_sent boolean not null default false;
alter table public.bookings add column if not exists reminder_teacher_sent boolean not null default false;

create or replace function public.bookings_reset_notices_on_move()
returns trigger
language plpgsql
as $$
begin
  new.dst_notice_sent := false;
  new.reminder_student_sent := false;
  new.reminder_teacher_sent := false;
  return new;
end;
$$;
drop trigger if exists bookings_reset_notices_on_move on public.bookings;
create trigger bookings_reset_notices_on_move
  before update of lesson_date, lesson_time on public.bookings
  for each row
  when (old.lesson_date is distinct from new.lesson_date or old.lesson_time is distinct from new.lesson_time)
  execute procedure public.bookings_reset_notices_on_move();

-- === admin actions are logged by the database =====================
-- The owners' log only had what admin.html chose to write after an action;
-- the same actions made through the API left no trace.
create or replace function public.log_admin_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  changed text;
  target text;
  label text;
begin
  if auth.uid() is null or not public.is_admin() then
    return new;
  end if;
  if tg_table_name = 'profiles' and new.id = auth.uid() then
    return new;
  end if;
  select string_agg(n.key, ',') into changed
  from jsonb_each(to_jsonb(new)) n
  where n.value is distinct from (to_jsonb(old) -> n.key)
    and n.key not in ('last_active_at', 'is_online', 'updated_at');
  if changed is null then
    return new;
  end if;
  target := coalesce(to_jsonb(new) ->> 'id', '');
  label := case when tg_table_name = 'profiles' then to_jsonb(new) ->> 'name' end;
  insert into admin_actions (admin_name, action, target_type, target_id, target_label, details)
  values ('', 'db_update', tg_table_name, target, label, left(changed, 500));
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['profiles', 'withdrawal_requests', 'disputes', 'attendance_reports', 'message_reports', 'teacher_reports'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_log_admin_change', t);
    execute format('create trigger %I after update on public.%I for each row execute procedure public.log_admin_change()', t || '_log_admin_change', t);
  end loop;
end;
$$;

-- === email verification, enforced by the database too =============
-- The site and the app sent an unverified account to the code screen, but
-- nothing on the server checked: a script could sign up with anyone's
-- address and message teachers, open conversations or review. Accounts
-- from before verification existed (2026-09-29, auth.js's cutoff) are
-- exempt, as on the site.
create or replace function public.email_ok(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select p.email_verified or p.created_at < timestamptz '2026-09-29 00:00:00+00'
    from profiles p where p.id = p_uid
  ), false);
$$;
revoke all on function public.email_ok(uuid) from public, anon;
grant execute on function public.email_ok(uuid) to authenticated;

create or replace function public.require_verified_email()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') = 'authenticated' and not public.is_admin() and not public.email_ok(auth.uid()) then
    raise exception 'email_not_verified: e-posta adresini doğrulaman gerekiyor';
  end if;
  return new;
end;
$$;

do $$
declare
  t text;
begin
  -- (not referrals: register.html files that right after sign-up, before
  -- the code - its own policy already limits it to brand-new accounts)
  foreach t in array array['messages', 'conversations', 'reviews', 'attendance_reports', 'disputes', 'teacher_reports'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_require_verified_email', t);
    execute format('create trigger %I before insert on public.%I for each row execute procedure public.require_verified_email()', t || '_require_verified_email', t);
  end loop;
end;
$$;

-- === masked_reviews: the reviewer's last lesson, coarsely =======
-- Everyone saw each reviewer's exact last-lesson time (with busy times,
-- when they study). Others now get only "within the last 30 days" (today's
-- date) or nothing - what the app's "Aktif öğreniyor" label needs.
create or replace view public.masked_reviews
as
select
  r.id,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then r.booking_id
  end as booking_id,
  r.teacher_id,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then r.student_id
  end as student_id,
  case
    when auth.uid() = r.student_id then r.student_name
    when auth.uid()::text = r.teacher_id then r.student_name
    when public.is_admin() then r.student_name
    else public.short_display_name(r.student_name)
  end as student_name,
  r.stars,
  r.comment,
  r.created_at,
  (
    select case when p.role = 'student' then nullif(trim(p.country), '') end
    from public.profiles p
    where p.id = r.student_id
  ) as student_country,
  lessons.n as student_lessons,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then lessons.last_at
    when lessons.last_at > now() - interval '30 days' then date_trunc('day', now())
  end as student_last_lesson_at,
  (
    select t.goal
    from public.level_test_results t
    where t.user_id = r.student_id and t.goal is not null
    order by t.created_at desc
    limit 1
  ) as student_goal
from public.reviews r
left join lateral (
  select
    count(*)::integer as n,
    max((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) as last_at
  from public.bookings b
  where b.student_id = r.student_id
    and b.teacher_id = r.teacher_id
    and b.status <> 'cancelled'
    and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone <= now()
) lessons on true;

grant select on public.masked_reviews to anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.masked_reviews from public, anon, authenticated;

create or replace function public.handle_new_attendance_report()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- migration_112.sql: only "the teacher never came" hides them while
  -- it's reviewed - a late start is a warning, a technical problem isn't
  -- misconduct
  if new.type <> 'no_show' then
    return new;
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  update profiles
  set hidden_from_new_students = true,
      hidden_reason = coalesce(penalty_hide_reason, new.type),
      hidden_at = now()
  where id::text = new.teacher_id
    and coalesce(is_banned, false) = false;

  -- migration_142.sql: the bypass ends with this one write - it lasts the
  -- whole transaction otherwise, and the client's next statement in it
  -- (a GraphQL request runs several) would skip the profile locks too
  perform set_config('armus.attendance_system_update', 'off', true);

  return new;
end;
$$;

create or replace function public.self_unhide_from_new_students(p_ack boolean default false)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  t record;
begin
  select * into t from profiles where id = auth.uid();
  if t is null then
    return 'no_action';
  end if;

  if t.penalty_hide_reason is distinct from 'trial_no_show' or t.trial_hidden_tier = 0 then
    return 'no_action';
  end if;

  if exists (
    select 1 from attendance_reports
    where teacher_id = auth.uid()::text and status in ('open', 'explained')
      and type = 'no_show'
  ) then
    return 'not_eligible';
  end if;

  if t.trial_unhide_eligible_at is null or now() < t.trial_unhide_eligible_at then
    return 'not_eligible';
  end if;

  if t.trial_unhide_requires_ack and not p_ack then
    return 'ack_required';
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  update profiles
  set hidden_from_new_students = false,
      hidden_reason = null,
      hidden_at = null,
      penalty_hide_reason = null,
      trial_hidden_tier = 0,
      trial_unhide_eligible_at = null,
      trial_unhide_requires_ack = false
  where id = auth.uid();

  -- migration_142.sql: the bypass ends with this write
  perform set_config('armus.attendance_system_update', 'off', true);

  return 'ok';
end;
$$;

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

      if month_lesson_count > 0 and (month_late_count::numeric / month_lesson_count) > 0.05 then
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

-- === login throttle ========================================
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

-- === referral rewards =======================================
-- The reward was paid the moment the friend's first non-trial booking row
-- appeared - also one covered by a lesson credit, and never taken back if
-- that lesson was cancelled - and any account could name a referrer at
-- any time. So second accounts (or a chain of them, each paying the next
-- with its reward credit) farmed free lessons from one payment. Now:
--   - a referral can only be filed by a new account (its first day, no
--     lessons yet), as "pending", and never back to the person who
--     referred you;
--   - the reward waits until the friend's first regular lesson paid by
--     card has actually been held: its end + 24 hours (the report window)
--     passed, not cancelled, no teacher no-show / technical refund, no
--     chargeback, nothing refunded. An hourly job pays it.

drop policy if exists "referrals_insert_self" on public.referrals;
create policy "referrals_insert_self"
  on public.referrals for insert
  with check (
    auth.uid() = referred_id
    and status = 'pending'
    and rewarded_at is null
    and rewarded_booking_id is null
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.created_at > now() - interval '1 day'
    )
    and not exists (select 1 from public.bookings b where b.student_id = auth.uid())
    and not exists (
      select 1 from public.referrals r
      where r.referrer_id = auth.uid() and r.referred_id = referrals.referrer_id
    )
  );

drop trigger if exists armus_reward_referral on public.bookings;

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

revoke all on function public.reward_due_referrals() from public, anon, authenticated;

select cron.schedule('armus-referral-rewards', '23 * * * *', $$ select public.reward_due_referrals(); $$);

-- === a 25-minute trial's credit ===================================
-- A credit with its own teacher covered any lesson at the price it was
-- paid for - so a cancelled half-price 25-minute trial came back as a
-- credit that paid for a whole 50-minute lesson (and the teacher was paid
-- half). Credits now remember the length they paid for; a shorter one
-- covers a longer lesson only for what it's worth, the card pays the rest
-- (create-payment, bookings.js and the app's credits.ts read it).
alter table public.lesson_credits add column if not exists duration_minutes smallint not null default 50;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'lesson_credits_duration_minutes_check') then
    alter table public.lesson_credits add constraint lesson_credits_duration_minutes_check check (duration_minutes in (25, 50));
  end if;
end;
$$;

-- the ones already out there: from a 25-minute trial, by its booking or its payment
update public.lesson_credits c set duration_minutes = 25
from public.bookings b
where c.source_booking_id = b.id and b.duration_minutes = 25
  and c.source in ('refund', 'payment_issue') and c.duration_minutes <> 25;
update public.lesson_credits c set duration_minutes = 25
from public.pending_payments p
where c.pending_payment_id = p.id and p.duration_minutes = 25 and p.type = 'trial'
  and c.source in ('refund', 'payment_issue') and c.duration_minutes <> 25;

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
  select id, student_id, teacher_id, teacher_name, price, duration_minutes into b from bookings where id = p_booking_id;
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


-- === a credit from a charged payment that couldn't be booked ========
-- A payment_issue credit (the teacher was banned or had blocked the student
-- while the student was paying, the slot was taken, the time had passed)
-- points at a payment in 'slot_taken' / 'time_passed' - the card WAS
-- charged. package-credits now refunds those like any other lesson credit;
-- the page's "refundable" flag says the same. A charged-back payment is
-- never refundable (the bank already returned it).
create or replace function public.my_stranded_lesson_credits()
returns table (teacher_id text, teacher_name text, lessons integer, total_value numeric, refundable_from timestamptz, refundable boolean)
language sql
stable
security definer
set search_path = public
as $$
  select c.teacher_id,
         max(c.teacher_name),
         count(*)::integer,
         coalesce(sum(c.value), 0),
         min(c.stuck_since) + interval '30 days',
         bool_and(c.value is not null
                  and p.iyzico_payment_transaction_id is not null
                  and p.type in ('lesson', 'trial')
                  and p.status in ('succeeded', 'slot_taken', 'time_passed')
                  and p.chargeback_at is null)
  from public.stranded_lesson_credits(auth.uid()) c
  left join pending_payments p on p.id = c.pending_payment_id
  group by c.teacher_id;
$$;
revoke all on function public.my_stranded_lesson_credits() from public, anon;
grant execute on function public.my_stranded_lesson_credits() to authenticated;

-- ######################################################################
-- SIGN-UP WITH APPLE OR GOOGLE (migration_143.sql)
-- ######################################################################
-- migration_143: sign-up with Apple or Google (the app's new buttons)
--
-- handle_new_user makes the profile for every new account. For an account
-- made through Google or Apple it now also
--   - marks the email as verified: the provider already checked it (the
--     claim is in the provider's own data, which the client can't write -
--     an email sign-up's metadata is ignored here), so these students
--     skip the 6-digit code
--   - takes the name from Google's "full_name" when "name" is missing
--     (Apple sends no name in its token; the app saves it after sign-in)
--   - always makes a student
-- Email sign-ups work exactly as before.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  v_provider text := coalesce(new.raw_app_meta_data->>'provider', 'email');
  v_social boolean := v_provider in ('google', 'apple');
begin
  insert into public.profiles (id, email, name, role, city, referral_code, email_verified)
  values (
    new.id,
    new.email,
    coalesce(nullif(new.raw_user_meta_data->>'name', ''), case when v_social then new.raw_user_meta_data->>'full_name' end, ''),
    case when v_social then 'student' else coalesce(new.raw_user_meta_data->>'role', 'student') end,
    case when v_social then null else new.raw_user_meta_data->>'city' end,
    upper(left(replace(new.id::text, '-', ''), 10)),
    v_social and new.email is not null and coalesce(new.raw_user_meta_data->>'email_verified', 'false') = 'true'
  );
  return new;
end;
$$;

-- ######################################################################
-- BOOKING NOTICE (migration_144.sql)
-- ######################################################################
-- migration_144.sql: how far ahead a lesson has to be booked, chosen by
-- the teacher - 12 or 24 hours.
--
-- Until now a student could book any open time that hadn't started yet,
-- even one starting in ten minutes. Each teacher now picks 12 or 24 hours
-- (Haftalık Uygunluk on the site, Programım in the app); everyone starts
-- at 12. The booking pages and the app hide the times inside it, and
-- create-payment / reschedule-booking refuse them. (The demo teachers
-- have no profile: nothing changes for them.)
--
-- Run once in the Supabase SQL Editor, BEFORE deploying create-payment
-- and reschedule-booking (they read the new column); safe to run again.

alter table public.profiles
  add column if not exists min_booking_notice_hours smallint not null default 12;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_min_booking_notice_hours_check') then
    alter table public.profiles
      add constraint profiles_min_booking_notice_hours_check check (min_booking_notice_hours in (12, 24));
  end if;
end $$;

-- the public teacher view: migration_133.sql's definition, unchanged, plus
-- the new column at the end (CREATE OR REPLACE VIEW only allows adding
-- columns at the end of the list)
create or replace view public.masked_profiles
as
select
  p.id,
  case
    when auth.uid() = p.id then p.name
    when public.is_admin() then p.name
    when p.role = 'teacher' then public.short_display_name(p.name)
    else p.name
  end as name,
  p.photo_url,
  p.video_url,
  p.title,
  p.price,
  p.subject_taught,
  p.availability,
  p.bio,
  p.languages,
  p.weekly_availability,
  p.availability_dates,
  p.is_online,
  p.timezone,
  p.is_banned,
  p.hidden_from_new_students,
  p.hidden_until,
  p.role,
  p.status,
  p.last_active_at,
  case when p.role = 'teacher' then p.country end as country,
  case when p.role = 'teacher' then p.min_booking_notice_hours end as min_booking_notice_hours
from public.profiles p
where
  p.status = 'approved'
  or auth.uid() = p.id
  or public.is_admin()
  or exists (
    select 1 from public.conversations c
    where (c.student_id = auth.uid() and c.teacher_id = p.id)
       or (c.teacher_id = auth.uid() and c.student_id = p.id)
  );

-- still read-only for clients (migration_142.sql)
revoke insert, update, delete, truncate, references, trigger on public.masked_profiles from public, anon, authenticated;

-- ######################################################################
-- BUG AND SECURITY SWEEP (migration_145.sql)
-- ######################################################################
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
