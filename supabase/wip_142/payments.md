## Findings

### PAY-1: A credit from a 25-minute trial (half price) pays for a full 50-minute lesson with the same teacher, and the cycle can be repeated forever
- Severity / confidence: high / high
- Where:
  - supabase/functions/create-payment/index.ts:305-307 (the same rule is copied in bookings.js:279-280 and mobile/lib/credits.ts:51-53)
    ```ts
    if (sameTeacher && !credit.transferred_at) {
      return { credit, bookingPrice: value, topUp: 0, leftover: 0 };
    }
    ```
  - supabase/migration_112.sql:1136-1137 (live refund_booking_to_credit): when a card-paid lesson is cancelled, the new credit is worth what the card paid (`values (..., p.price, 'refund', p.id)`). For a 25-minute trial, `p.price` is half the teacher's price (create-payment/index.ts:589 `Math.round(pricePerLesson / 2)`).
  - supabase/functions/payment-callback/index.ts:231-238 (`value: Number(pending.price)`): the time_passed, slot_taken and AR005 paths also turn a paid 25-minute trial into a credit worth half the price. Line 418 says a 25-minute trial "gets a credit (below) instead of a full regular lesson". That credit then pays for a full regular lesson anyway.
  - create-payment/index.ts:583: a trial cancelled 12 or more hours ahead does not count as "taken", so the student can book a new trial right away.
- Problem: For a credit with its own teacher, the price is locked to the credit's `value` whatever the lesson type or length. The rule exists so that a teacher's later price rise does not cost the student more. migration_137 added half-price 25-minute trials, and a credit created from one of them is still treated as "one lesson". Nothing records that the credit only paid for 25 minutes. As a result a credit worth P/2 covers a 50-minute regular lesson with no card top-up (`topUp: 0`), and the booking is written with `price = P/2`. Teacher earnings are worked out from `booking.price` (dashboard.html:4955), so the teacher is paid half for a full lesson. A card top-up on a 25-minute trial with another teacher has the same problem: on cancellation the credit is folded to `value + p.price = P_B/2`, becomes that teacher's own credit, and is no longer marked as transferred (migration_112.sql:1121-1129).
- Scenario: Teacher T charges 800 TL.
  1. A student books a 25-minute trial with T for next week and pays 400 by card.
  2. The student cancels it at once (12 or more hours ahead), so refund_booking_to_credit creates a credit {teacher T, value 400, source 'refund'}.
  3. The student books a regular 50-minute lesson with T. create-payment picks that credit (`bookingPrice: 400, topUp: 0`) and books it with no card step. booking.html:1489-1493 even shows the lesson as "Ücretsiz".
  4. Because the trial was cancelled early, steps 1-3 can be repeated without limit. Every regular lesson with T then costs 400 instead of 800, and T is paid on 400.
  I replayed this offline with bookings.js's own armusPickCreditForBooking: a credit worth 400 for a lesson priced 800 returns `{bookingPrice: 400, topUp: 0, leftover: 0}`. A student can reach the same result without cancelling: start the checkout for a 25-minute trial a few minutes before it begins and pay after the start time, which takes the time_passed path. An honest student who cancels a short trial will also run into this through the normal UI.
- Fix: Record what a credit is worth in minutes, and lock the price only for a lesson no longer than that.
  ```sql
  alter table lesson_credits add column if not exists duration_minutes smallint not null default 50;
  alter table lesson_credits drop constraint if exists lesson_credits_duration_minutes_check;
  alter table lesson_credits add constraint lesson_credits_duration_minutes_check check (duration_minutes in (25, 50));
  -- backfill credits that came from 25-minute trials
  update lesson_credits c set duration_minutes = 25
    from bookings b where c.source_booking_id = b.id and c.source = 'refund' and b.duration_minutes = 25;
  update lesson_credits c set duration_minutes = 25
    from pending_payments p where c.pending_payment_id = p.id and c.source = 'payment_issue' and p.duration_minutes = 25;
  ```
  In refund_booking_to_credit, also select `b.duration_minutes`. Set `duration_minutes = b.duration_minutes` both on the card-paid insert and on the top-up fold. In payment-callback creditForUnbookedPayment, set `duration_minutes: pending.duration_minutes` on both the insert and the fold. In all three copies of creditCoverage, pass the booking's length (`durationMinutes`) and change the same-teacher rule to:
  ```ts
  if (sameTeacher && !credit.transferred_at && Number(credit.duration_minutes ?? 50) >= durationMinutes) {
    return { credit, bookingPrice: value, topUp: 0, leftover: 0 };
  }
  // otherwise fall through to the value-based top-up rule below
  ```
  With this change, a 25-minute credit used for a 50-minute lesson needs a card top-up of P - P/2.

### PAY-2: Referral rewards can be farmed with your own second accounts, and are paid out even when no lesson is paid for or held
- Severity / confidence: high / high
- Where:
  - supabase/migration_71.sql:87-90 (live, never redefined; schema.sql:694-696 has the same policy)
    ```sql
    create policy "referrals_insert_self" on referrals for insert
      with check (auth.uid() = referred_id);
    ```
  - supabase/migration_110.sql:286-321 (live armus_reward_referral_on_first_real_booking, an AFTER INSERT trigger on bookings): it rewards on the first non-trial booking insert and gives `value = new.price` with `new.teacher_id`.
  - register.html:460 is the only intended caller, but the policy accepts this insert from any account, at any time, naming any referrer.
- Problem:
  1. Any account can add a referral row for itself at any time with any `referrer_id`. The only rule is `referrer_id <> referred_id`, so a person's own second account can name their main account.
  2. The reward is paid when the booking row is inserted. It does not check that a card payment exists: a booking paid by a credit also triggers it, including one paid by a credit from PAY-1. It does not check that the lesson takes place.
  3. The reward is never taken back. refund_booking_to_credit returns the referred student's money as a credit and leaves the referrer's reward credit alone.
  4. The reward is an own-teacher credit worth `new.price`, so it pays for any lesson with that teacher at that price.
- Scenario: Student M creates a second account X.
  1. X runs `armusSupabase.from("referrals").insert({ referrer_id: M, referred_id: X })`.
  2. X books a regular lesson with teacher T and pays 800. The trigger gives M a credit {T, value 800, source 'referral'}.
  3. X cancels 12 or more hours ahead and gets its own 800 credit back.
  M now has a free lesson, and X still has all of its money as a credit. Each extra account repeats this for nothing. With PAY-1, X only ever pays 400 and keeps it as a credit. If T is in on it (T's own student accounts referring each other), ARMUS pays T's share of each "free" lesson from its own pocket. admin_fraud_flags (migration_112.sql:1013-1071) does not look at referral pairs, and it only reports after the fact anyway.
- Fix:
  (a) Only let a brand-new account with no bookings add a referral:
  ```sql
  drop policy if exists "referrals_insert_self" on referrals;
  create policy "referrals_insert_self" on referrals for insert with check (
    auth.uid() = referred_id
    and status = 'pending' and rewarded_at is null and rewarded_booking_id is null
    and exists (select 1 from profiles p where p.id = auth.uid() and p.created_at > now() - interval '1 hour')
    and not exists (select 1 from bookings b where b.student_id = auth.uid())
  );
  ```
  (b) Pay the reward only after a card-paid lesson has actually been held and the payout hold is over. Do not pay it on insert:
  ```sql
  drop trigger if exists armus_reward_referral on bookings;
  create or replace function public.reward_due_referrals() returns integer
  language plpgsql security definer set search_path = public as $$
  declare r record; n integer := 0;
  begin
    for r in
      select ref.id as referral_id, ref.referrer_id, b.id as booking_id, b.teacher_id, b.teacher_name, p.price
      from referrals ref
      join lateral (
        select * from bookings b
        where b.student_id = ref.referred_id and b.type <> 'trial' and b.status = 'confirmed'
          and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
              + make_interval(mins => b.duration_minutes) + interval '7 days' < now()
        order by b.lesson_date, b.lesson_time limit 1
      ) b on true
      join pending_payments p on p.booking_id = b.id and p.status = 'succeeded'
        and p.credit_id is null and p.chargeback_at is null and coalesce(p.refunded_amount, 0) = 0
      where ref.status = 'pending'
    loop
      update referrals set status = 'rewarded', rewarded_at = now(), rewarded_booking_id = r.booking_id
      where id = r.referral_id and status = 'pending';
      if found then
        insert into lesson_credits (student_id, teacher_id, teacher_name, source_booking_id, value, source)
        values (r.referrer_id, r.teacher_id, r.teacher_name, r.booking_id, r.price, 'referral');
        n := n + 1;
      end if;
    end loop;
    return n;
  end $$;
  revoke all on function public.reward_due_referrals() from public, anon, authenticated;
  ```
  Then add `select public.reward_due_referrals();` to the `armus-daily-policies` cron. It would also help to add a "referrer and referred share a sign-in IP or card" row to admin_fraud_flags.

### PAY-3: The reconcile job marks a checkout as unpaid for good when iyzico returns an error, so a real charge can end up with no booking and no credit
- Severity / confidence: medium / medium (this depends on iyzico sometimes returning an error response, as opposed to a network exception, for a checkout that was in fact paid)
- Where: supabase/functions/payment-callback/index.ts:178-180 and 564-581
  ```ts
  function isPaid(result: any) {
    return result?.status === "success" && result?.paymentStatus === "SUCCESS";
  }
  ...
  try { result = await retrieveCheckout(row.iyzico_token); } catch (err) { ...; continue; }
  if (!isPaid(result)) {
    await supabaseAdmin.from("pending_payments")
      .update({ status: row.status === "pending" ? "expired" : row.status, last_reconciled_at: stamp }) ...
    await releaseHeldCredit(supabaseAdmin, row);
  ```
- Problem: The iyzipay client only calls back with `err` on a transport failure. When iyzico itself returns an error (system error, rate limit, or a token lookup refused because the token is older than the 30-minute checkout window), the client returns `{status: "failure", errorCode, ...}` as a normal result. The reconcile job counts that as "not paid". It stamps `last_reconciled_at`, so the row is never checked again, and sets the status to `expired`, or leaves `failed` stamped. The comment at line 531-533 says "a row iyzico couldn't be asked about stays for the next run", but that only holds for exceptions. The browser path does the same at line 756-759, but its row stays `failed` without a stamp, so reconcile looks at it once more. That single further check is where this failure happens.
- Scenario: A student pays, and the browser never reaches payment-callback (the tab is closed or the network drops). This is exactly the case reconcile exists for. At minute 35+ the one retrieve call gets an iyzico error response. The row becomes `expired` and any held top-up credit is released. The card was charged, but there is no booking, no credit, and no `paid_no_booking` flag for an admin to find. The student only finds out from their bank statement.
- Fix: Treat a row as unpaid only when iyzico actually reports on the payment: `result.status === "success" && result.paymentStatus !== "SUCCESS"`. For any other response, `continue` without stamping and keep a retry count. After N attempts, or 48 hours, set the row to `paid_no_booking`-style manual review instead of `expired`. Better still, do not depend on the checkout token at this point: look the payment up with `iyzipay.payment.retrieve({ locale, paymentConversationId: row.conversation_id })`, which still works after the checkout token has expired. Apply the same "is this a definite answer?" test in the browser path (line 756).

### PAY-4: Real card payments are taken for demo teachers, who do not exist
- Severity / confidence: medium / medium (this assumes the demo teachers are still listed on the live site, which the code does)
- Where:
  - marketplace.js:230-232: `return TEACHERS.concat(await armusGetRegisteredTeachers(viewerId));` lists every demo teacher for everyone.
  - supabase/functions/create-payment/index.ts:458-482: `DEMO_TEACHER_PRICES = { sarah: 800, ... }`. Lessons and packages are priced, slot-checked and charged for these ids.
  - supabase/migration_112.sql:1167 (lesson_credit_is_stuck) needs a UUID teacher id, so a credit held with a demo teacher is never "stuck". It cannot be refunded under refund_credits, and it expires after 6 months (1193-1197).
- Problem: create-payment and payment-callback take money for teacher ids such as "sarah", for which there is no account and no person to teach. A single lesson paid this way can only come back as a lesson credit with that same demo teacher (cancel-booking, or an upheld no-show). That credit can never be refunded to the card, and it is only usable for a trial with someone else.
- Scenario: With `IYZICO_BASE_URL` pointed at production, a student books "Sarah" for 800 TL. Nobody teaches the lesson. The student's only recourse is a credit with "sarah", which cannot be refunded and lapses after 6 months. The only exceptions are a trial with another teacher, or support stepping in.
- Fix: Before taking live payments, refuse demo ids in create-payment, for example `if (isDemoTeacher) return jsonResponse({ error: "Öğretmen bulunamadı ya da şu anda ders vermiyor." }, 400);`. Then either drop TEACHERS from armusGetMarketplaceTeachers, or show demo cards as not bookable, in booking.html and in the app.

### PAY-5: Credits created when a paid booking failed are shown as refundable, but they can never be refunded to the card
- Severity / confidence: low / high
- Where:
  - supabase/functions/package-credits/index.ts:151: `... || payment.status !== "succeeded" || payment.chargeback_at) { notRefundable += group.length; continue; }`
  - supabase/migration_112.sql:1225: stranded_lesson_credits includes `source in ('refund', 'payment_issue')`. Line 1245: my_stranded_lesson_credits sets `refundable` without checking `p.status`.
  - supabase/functions/payment-callback/index.ts:451-461: AR002 (the teacher was banned while the student was paying) and AR008 (the teacher blocked the student) create a `payment_issue` credit that points at a payment whose status is `slot_taken`.
- Problem: A `payment_issue` credit always points at a payment in `slot_taken` or `time_passed`, never `succeeded`. refundCredits therefore always puts such credits in the not-refundable group. The worst affected are the AR002 and AR008 cases: the credit is tied to a teacher who is banned or blocking the student, so it is stuck from the moment it is created. That is exactly the case the 30-day card refund was built for.
- Scenario: A student pays for a lesson, and the teacher is banned while the student is on iyzico's page. The student gets a credit with the banned teacher. After 30 days my-lessons.html and the app show it as refundable. "refund_credits" then answers "Bu dersler otomatik iade edilemiyor... destek ekibimize yaz", and the money stays stuck until support handles it by hand.
- Fix: In refundCredits, accept the statuses that represent a real charge for lesson and trial payments: `!["succeeded", "slot_taken", "time_passed"].includes(payment.status)`. Make the same change in my_stranded_lesson_credits: `bool_and(c.value is not null and p.iyzico_payment_transaction_id is not null and p.type in ('lesson','trial') and p.status in ('succeeded','slot_taken','time_passed') and p.chargeback_at is null)`.

### PAY-6: The no-overlap trigger takes no lock, so two paid lessons that overlap can both be booked
- Severity / confidence: low / medium
- Where: supabase/migration_137.sql:33-64 (live enforce_no_overlapping_bookings). It runs `if exists (select 1 from bookings b where b.teacher_id = new.teacher_id ... overlapping ...)` and takes no lock. The unique index `bookings_teacher_slot_unique` only catches bookings at the identical (date, time).
- Problem: Under READ COMMITTED, two transactions inserting 10:00 and 10:30 for the same teacher can both run the `exists` check before either commits, and then both insert. Compare the one-trial trigger (migration_110.sql:144), which takes `pg_advisory_xact_lock` for exactly this reason.
- Scenario: Two students finish iyzico checkouts for 10:00 and 10:30 with the same teacher at the same moment, or two credit-paid bookings race. Both payment-callback (or create-payment) inserts succeed. The teacher then has two paid lessons that overlap by 20 minutes, and one student gets a short lesson or none, followed by a no-show refund.
- Fix: Add `perform pg_advisory_xact_lock(hashtext('armus-teacher-slot:' || new.teacher_id));` as the first statement after the `cancelled` early return in enforce_no_overlapping_bookings. The function is volatile, so the following `exists` query will see rows committed by the transaction that held the lock.

### PAY-7: An expired credit can still be spent until the daily job runs, and credits can be kept from expiring by parking them on lessons far in the future
- Severity / confidence: low / high
- Where:
  - supabase/functions/create-payment/index.ts:606-613 selects credits with `.eq("status", "available")` and does not check `expires_at`.
  - supabase/migration_112.sql:1184-1201 and 1286-1294: credits are only marked `expired` once a day (`17 6 * * *` UTC).
  - create-payment/index.ts:555-571 has no upper limit on the lesson date (reschedule-booking stops at 60 days, line 264).
  - migration_112.sql:1140-1144: a returned credit-paid lesson restores the credit with `expires_at = greatest(..., now() + interval '30 days')`.
- Problem / Scenario:
  1. A credit whose `expires_at` has passed can still pay for a booking for up to about 24 hours.
  2. A student whose credit is about to expire books a lesson with it for, say, 2028-01-01. The teacher's grid is weekly, so any date passes the check. Shortly before that date they cancel 12 or more hours ahead and get the credit back with 30 more days. Repeating this keeps the credit alive indefinitely, against the 6-month rule, and holds the teacher's slot on dates far ahead.
- Fix: In create-payment, add `.or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)` to the credits query. Do the same in booking.html and mobile/lib/credits.ts getAvailableCredits so the UI matches. Cap the lesson date in create-payment with the same 60 days reschedule-booking uses: `if (lessonStart.getTime() > Date.now() + 60 * 86_400_000) return 400`.

### PAY-8: reschedule-booking's early overlap check assumes every lesson is 50 minutes, so it wrongly rejects moves next to 25-minute trials
- Severity / confidence: low / high
- Where: supabase/functions/reschedule-booking/index.ts:41 `const LESSON_MINUTES = 50;` and 296-301
  ```ts
  const lessonMs = LESSON_MINUTES * 60_000;
  return start < newStart.getTime() + lessonMs && start + lessonMs > newStart.getTime();
  ```
- Problem: Since migration_137, the database trigger uses each lesson's own `duration_minutes`, but this early check neither selects `duration_minutes` nor uses it.
- Scenario: A teacher has a 25-minute trial at 10:00. A student tries to move their lesson to 10:30, which is free (the trial ends at 10:25, and create-payment would book that slot without complaint). reschedule-booking answers "Bu saat az önce doldu...". The same happens when the lesson being moved is itself a 25-minute trial and the slot next to it is taken.
- Fix: Select `duration_minutes` in the `nearby` query. Compare `start + (b.duration_minutes || 50) * 60_000 > newStart` against `newStart + (booking.duration_minutes || 50) * 60_000 > start`.

## Checks with nothing found
- Price integrity: create-payment ignores any price sent by the client. It works out the price from `profiles.price` (create-payment/index.ts:532, 589-590). Duration is forced to 50 unless the type is `trial` (388). `type` must be trial, lesson or package (393). Package `quantity` must be an integer from 1 to 200 (417). The teacher must be approved, not banned or hidden, and not blocking the student. The student must not be the teacher. The slot must be on the teacher's grid and in the future, in the teacher's time zone. payment-callback books from the server-side `pending_payments` row and never from anything in the redirect.
- The mobile and web callers (booking.html, mobile/lib/payments.ts, mobile/app/booking/[id].tsx, mobile/app/package/[teacherId].tsx) send price and quantity for display only; the server works the real amount out again. The app only accepts redirects whose origin is exactly https://armus.com.tr (payments.ts:110-130).
- payment-callback checks every payment with iyzico using a token looked up from its own database (`checkoutForm.retrieve`) and never trusts the redirect. Replaying a token after it has settled only redirects. Each row is claimed with a conditional `pending|failed -> processing` update, which both the browser path and reconcile use, so two callbacks, or a callback and reconcile, cannot both book or both grant credits. A row in `processing` is never claimed a second time.
- The top-up hold is reserved and claimed conditionally (`status='reserved' and reserved_payment_id=pending.id`). Releases are conditional too, so a hold cannot be spent twice through a callback and reconcile together.
- Credit-paid bookings claim the credit with a conditional `available -> used` update before inserting, and give it back if the insert fails (create-payment/index.ts:638-677).
- A credit with another teacher is refused for anything but a trial (create-payment/index.ts:300). A transferred credit, or one with another teacher, follows the value-plus-top-up rule. A used, reserved, refunded or forfeited credit is never selected.
- package-credits withdraw: requires the 14-day window, `refunded_amount = 0`, no chargeback, and every one of the package's `quantity` credits to be claimed as `available`, otherwise it puts them back. It cannot be used after any lesson was used, after a "refund", or twice.
- package-credits refund and refund_credits: each credit is claimed with `available -> refunded` before iyzico is called and put back if the refund fails. The amount is capped at what is left on the payment. Chargebacks are excluded. Used lessons cannot be refunded, and a transfer only moves `available` credits, so "transfer then refund" does not refund anything twice.
- The transfer's new teacher goes through the same checks as create-payment (approved, not banned or hidden, not blocking the student), and the transferred credit keeps its value with `transferred_at` set.
- One trial per teacher: create-payment checks first, and bookings_enforce_one_trial uses an advisory lock (migration_110.sql:131-157). A late-cancelled trial still counts. payment-callback books a paid 50-minute trial as a regular lesson on AR005 and turns a 25-minute one into a credit. That credit is safe except for PAY-1.
- The 25-minute trial price is worked out on the server (`Math.round(price/2)`). `duration_minutes = 25` is only allowed for trials, and the database checks it with bookings_duration_minutes_check.
- Referral rewards cannot be paid twice to the same referred account (`referred_id unique` plus `where status = 'pending'`). PAY-2 covers the problems that remain.
- cancel-booking works out the 12-hour line on the server, from the booking's own `teacher_timezone`. It refuses to cancel a lesson that has started. It claims the cancellation with a conditional `confirmed -> cancelled` update before refunding, so there is no double refund. A late student cancellation gives nothing back. A teacher or admin cancellation always refunds to credit. A credit-paid lesson gets back the same credit, not a new one.
- The teacher's monthly cancel limit: the AR003 trigger uses an advisory lock, a late teacher cancellation (under 12 hours) counts as 2, and the check runs on the same UPDATE. The block, cancel, unblock route is the documented exception in migration_112.
- Moving a lesson into a taken or past slot: apply_booking_reschedule re-checks status and start time, and refuses a time in the past (AR004). The no-overlap trigger and the unique index run on UPDATE as well (migration_107.sql:71-74). Students can only pick times on the teacher's grid. The move limits are enforced by trigger AR006.
- Paying while banned, locked (chargeback) or blocked is refused before any charge, and refused again by the AR007 and AR008 booking triggers. When that happens after payment, payment-callback grants a credit instead of leaving the money stuck.
- Side note, outside the money flow: the `x-armus-trigger-secret` value is committed in the migrations (e.g. migration_110.sql:386). Calling payment-callback's reconcile with it only does what the cron already does, so I found no money impact. The secret itself belongs to the secrets audit.
