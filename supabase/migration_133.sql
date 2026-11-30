-- ARMUS migration 133: a teacher's country on their public profile.
--
-- The app's teacher profile shows where the teacher is from, with the
-- country's flag (on the photo's corner and under the name). The country
-- is the one the teacher wrote on the application form
-- (apply-teacher.html, "Doğum ülkesi" - profiles.country), which only the
-- teacher and the admins could read until now: masked_profiles, the view
-- every student-side page reads another teacher's profile through, didn't
-- carry it.
--
-- Only a teacher's country is passed on - a student's row in this view
-- (a student a teacher has a conversation with) gets null, whatever
-- profiles.country holds.
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor.

-- Restates the view's existing definition in full (schema.sql explains
-- who it's visible to and the name-masking) plus the one new column,
-- appended at the end: CREATE OR REPLACE VIEW only allows adding columns
-- at the end of the list.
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
