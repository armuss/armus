
-- === PAY-5: a credit from a charged payment that couldn't be booked ========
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
