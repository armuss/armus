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

-- check: should print 12 for every teacher
select min_booking_notice_hours, count(*) from public.profiles where role = 'teacher' group by 1;
