-- === a 25-minute trial's credit (PAY-1) ===================================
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
