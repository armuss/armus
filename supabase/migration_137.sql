-- ARMUS migration 137: a 25-minute trial lesson.
--
-- A trial lesson can now be 25 minutes as well as 50 (the student picks
-- when booking it - booking.html and the app). It costs half the
-- teacher's lesson price (create-payment works the price out, as always).
-- Regular lessons and packages stay 50 minutes.
--
-- bookings.duration_minutes / pending_payments.duration_minutes: 50 or 25,
-- 25 only for a trial. Everything already booked is 50.
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor, BEFORE
-- deploying the new create-payment and payment-callback functions.

alter table public.bookings
  add column if not exists duration_minutes smallint not null default 50;

alter table public.bookings drop constraint if exists bookings_duration_minutes_check;
alter table public.bookings
  add constraint bookings_duration_minutes_check
  check (duration_minutes in (25, 50) and (duration_minutes = 50 or type = 'trial'));

alter table public.pending_payments
  add column if not exists duration_minutes smallint not null default 50;

alter table public.pending_payments drop constraint if exists pending_payments_duration_minutes_check;
alter table public.pending_payments
  add constraint pending_payments_duration_minutes_check
  check (duration_minutes in (25, 50));

-- migration_103.sql's overlap check, with each lesson's own length: a
-- 25-minute trial at 10:00 (until 10:25) no longer clashes with a lesson
-- at 10:30.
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

-- a report can be filed until 24 hours after the lesson ENDS - now at its
-- own length (migration_112.sql's policy otherwise unchanged)
drop policy if exists "attendance_reports_insert_own_student" on public.attendance_reports;
create policy "attendance_reports_insert_own_student"
  on public.attendance_reports for insert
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
            <= now() - (case when attendance_reports.type = 'no_show' then interval '10 minutes' else interval '0' end)
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes) + interval '24 hours' >= now()
    )
  );

-- the "leave a review" email: 10-40 minutes after the lesson ENDS, at its
-- own length (same job, same name - scheduling it again replaces it)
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
