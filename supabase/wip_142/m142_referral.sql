-- === referral rewards (RPC-2, PAY-2) =======================================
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
      -- the teacher's student yet (RLS-10)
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
