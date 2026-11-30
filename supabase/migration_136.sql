-- ARMUS migration 136: a little about the student on each review.
--
-- The app's "Yorumlar" page (all of a teacher's reviews) shows, on each
-- review: how many lessons that student has had with the teacher, how
-- long ago their last one was ("Uzun süreli öğrenci" from 10 lessons,
-- "Aktif öğreniyor" within the last 30 days) and the goal they chose in
-- the level test, when they took one. masked_reviews passes these on:
--   student_lessons        - lessons with this teacher that have started
--                            and weren't cancelled
--   student_last_lesson_at - when the latest of them started
--   student_goal           - the goal of the student's latest level test
--                            (level_test_results.goal), or null
-- Nothing else about the student; the name stays masked as before.
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor (after
-- migration_135.sql).

-- Restates the view (migration_135.sql) plus the three new columns,
-- appended at the end: CREATE OR REPLACE VIEW only allows adding columns
-- at the end of the list.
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
