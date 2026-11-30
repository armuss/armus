-- ARMUS migration 134: six short questions after a student's first lesson
-- with a teacher.
--
-- After the first lesson a student has with a teacher (usually the trial
-- lesson), the website (class.html, my-lessons.html) and the app (the
-- class screen, Derslerim) ask six yes/no questions about it: did the
-- teacher correct your mistakes, ask about your goals, teach you something
-- new, give you time to speak, teach at your level, explain clearly. A
-- question can be left out (null). The answers are shown on the teacher's
-- profile only as totals, through teacher_first_lesson_feedback() below,
-- and only once at least 3 students have answered - so one student's own
-- answers can't be picked out.
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor.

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
