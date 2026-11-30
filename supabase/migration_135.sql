-- ARMUS migration 135: the reviewing student's country on their review.
--
-- The app's teacher profile shows each review with the student's country
-- flag next to their name ("Öğrencilerim ne diyor"). A student can now
-- write their country on their profile (the app's Profili düzenle, the
-- website's settings.html) - profiles.country, the same column a
-- teacher's application uses - and masked_reviews passes it on as
-- student_country. A student who gave none shows no flag.
--
-- Only the country is passed on - not the student's photo, city or full
-- name (student_name stays masked exactly as before).
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor.

-- Restates the view's existing definition in full (schema.sql explains the
-- masking) plus the one new column, appended at the end: CREATE OR REPLACE
-- VIEW only allows adding columns at the end of the list.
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
  ) as student_country
from public.reviews r;

grant select on public.masked_reviews to anon, authenticated;
