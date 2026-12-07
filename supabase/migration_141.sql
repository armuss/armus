-- ARMUS migration 141: deleting an account, for the other side of its
-- lessons.
--
-- A. A student deletes their account.
--    bookings.student_id was "on delete cascade": the student's lessons
--    vanished with them - including the ones their teacher had already
--    taught and not yet been paid out for (a teacher's earnings are
--    worked out from their bookings), and a lesson a few hours away that
--    a late cancellation would have paid the teacher for. Now:
--      - the lessons stay, under the name "Silinmiş hesap" (no other
--        student detail is on a booking), so past lessons stay in the
--        teacher's earnings;
--      - a lesson still to come is cancelled as the student's own
--        cancellation: under 12 hours to go (or already running) it's a
--        late one - "İptal edildi ve ücretlendirildi", a regular lesson
--        paid to the teacher as with any late cancellation (a trial's fee
--        stays with ARMUS, as for any late-cancelled trial); 12 hours or
--        more to go, it's simply cancelled and the slot is free again.
--      Nothing goes back to the student: the account is gone.
--    The foreign key goes, so the student's id stays on the lesson as it
--    was (each deleted student keeps their own id - "has this student
--    continued after the trial" still works per student).
--
-- B. A teacher deletes their account.
--    Their students' lessons still to come are cancelled with a lesson
--    credit back, exactly like a banned teacher's (migration_104.sql),
--    and the students are emailed (notify-lessons-cancelled,
--    "teacher_deleted"). Their credits with that teacher are "stuck"
--    (lesson_credit_is_stuck: the teacher has no profile any more), so
--    package lessons can be refunded or moved to another teacher right
--    away and other credits refunded after 30 days (my-lessons.html).
--
-- Both are called by the delete-account Edge Function (service role
-- only), before the account itself is deleted.
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor.
-- Safe to run again.

-- === A. a deleted student's lessons stay ===================================

do $$
declare
  fk text;
begin
  for fk in
    select c.conname
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.bookings'::regclass
      and c.contype = 'f'
      and c.confrelid = 'public.profiles'::regclass
      and a.attname = 'student_id'
  loop
    execute format('alter table public.bookings drop constraint %I', fk);
  end loop;
end;
$$;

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

-- === B. a deleted teacher's lessons go back to their students ==============
-- migration_104.sql's ban trigger, as a function delete-account calls;
-- returns the cancelled lessons for the students' emails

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
