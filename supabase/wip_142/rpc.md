# RPC / database-function audit (PREFIX: RPC)

Scope: every function, trigger function, cron job and session flag in supabase/schema.sql and the live migrations (all applied in order except 130/131, which don't exist in the repo anyway). I extracted the latest definition of each of the 91 functions from the migrations and compared it with schema.sql. They all match, except that seven notify_* / cancel_banned_teacher_future_lessons bodies in the migrations still contain the old literal secret. migration_124's DO block rewrote those in the live DB, so schema.sql shows the live state for them.

## Findings

### RPC-1: Guard-bypass flag `armus.attendance_system_update` stays on for the rest of the transaction, and clients can turn it on
- Severity / confidence: high (if pg_graphql is enabled) / medium. The code flaw itself is certain. Whether it can be exploited depends on the project having a multi-statement client endpoint. Supabase's `/graphql/v1` (pg_graphql) is one, and nothing in the repo disables it.
- Where:
  - Guards that skip all checks when the flag is on: `enforce_teacher_profile_lock` (schema.sql:804, live migration_104.sql:82) and `enforce_policy_columns_lock` (schema.sql:4748-4752, live migration_124.sql:217-221).
  - Setters that turn the flag on and never turn it off (`set_config(..., true)` lasts until the transaction ends):
    - `handle_new_attendance_report` (schema.sql:2630, live migration_112.sql:278). This is an AFTER INSERT trigger fired by a **student's own** insert of a `no_show` report.
    - `handle_attendance_report_resolution` (schema.sql:2794-2798, live migration_140.sql:70-74). It sets the flag on **any** status change, before it checks for dismissed/upheld. That includes the **reported teacher's own** `open -> explained` update, which `attendance_reports_update_participant_or_admin` and `enforce_attendance_report_update` both allow. After the flag is set, the function falls through both branches and returns.
    - `self_unhide_from_new_students` (schema.sql:4252, live migration_121.sql:111). This is an RPC that any authenticated teacher can call (it has no revoke).
  - `count_block_cancellations_on_unblock` does it right: it sets `armus.cancel_recount` back to 'off' (schema.sql:4894/4905).
- Problem:
  ```sql
  -- handle_new_attendance_report
  perform set_config('armus.attendance_system_update', 'on', true);
  update profiles set hidden_from_new_students = true ... ;
  return new;            -- flag is still 'on'
  -- enforce_teacher_profile_lock
  if coalesce(current_setting('armus.attendance_system_update', true), '') = 'on' then
    return new;          -- skips role/status/email/email_verified/is_banned/price/... locks
  ```
  The flag is meant to mark "this one trusted write". In practice it is a transaction-wide master key. Any later `profiles` update in the same transaction gets past both lock triggers. Only `enforce_owner_lock`, which has no flag escape, still applies, so `is_admin` and `is_owner` stay protected. PostgREST runs one statement per request, so a plain REST client can't follow up in the same transaction. pg_graphql runs every root mutation of a request inside one `graphql.resolve()` call, which is one transaction, and it reflects `profiles` and `attendance_reports` with their normal grants. pg_graphql 1.2+ also exposes volatile functions such as `self_unhide_from_new_students` as mutations.
- Scenario:
  - Student path: the student has one real lesson that started at least 10 minutes ago (it can be a cheap trial). They send one GraphQL request with `insertIntoattendance_reportsCollection(objects:[{booking_id, teacher_id, student_id: me, type:"no_show"}])` followed by `updateprofilesCollection(filter:{id:{eq:me}}, set:{role:"teacher", status:"approved", email_verified:true, account_locked:false})`. They become an approved, listed teacher with no admin review. `notify_teacher_status_change` even emails them "approved". A student locked for a chargeback (`account_locked`) or one banned less than 24 hours after a lesson can unlock or unban themselves the same way. `profiles.email`, which every notification reads, can also be redirected.
  - Teacher path: a teacher hidden by an open no-show report sends one request: `updateattendance_reportsCollection(set:{status:"explained", teacher_explanation:"..."})` followed by `updateprofilesCollection(set:{hidden_from_new_students:false, hidden_until:null, penalty_hide_reason:null, price:..., bio:"WhatsApp 05xx..."})`. They escape the hide and publish unreviewed listing fields, bypassing pending_changes and admin approval.
- Fix:
  1. Turn the flag off right after each trusted write.
  ```sql
  -- handle_new_attendance_report (after the update)
  perform set_config('armus.attendance_system_update', 'off', true);
  -- self_unhide_from_new_students (after the update)
  perform set_config('armus.attendance_system_update', 'off', true);
  -- mark_email_verified / sync_profile_email: same, with 'armus.email_verification_update'
  ```
  2. In `handle_attendance_report_resolution`, add `if new.status not in ('dismissed','upheld') then return new; end if;` **before** the `set_config`. Then add `perform set_config('armus.attendance_system_update','off',true);` before every later `return new`. An equivalent option is to set the flag on and off around each `update profiles`.
  3. The app doesn't use pg_graphql (no reference in the repo), so turn it off with `drop extension if exists pg_graphql;` or `revoke usage on schema graphql, graphql_public from anon, authenticated;`.
  4. Verify on the live DB with `select extversion from pg_extension where extname='pg_graphql';`.

### RPC-2: Referral reward counts credit-paid lessons as "real, paid", so one card payment can fund an endless chain of free lessons
- Severity / confidence: high / high (DB logic and create-payment path verified; the teacher-payout part is medium)
- Where: `armus_reward_referral_on_first_real_booking`, schema.sql:727-767 (live migration_110.sql:286-322). `referrals_insert_self` policy, schema.sql:694-696 (migration_71.sql:88). create-payment/index.ts:305-306 and 655-668.
- Problem:
  - The trigger fires AFTER INSERT on every booking. It rewards the referrer when `new.type <> 'trial'` and the student has no other non-trial booking. The comment says "a real booking costs the referred account real money", but nothing checks that the booking was card-paid.
  - create-payment books a regular lesson that a same-teacher credit covers with no charge at all. The booking is `type: 'lesson'` with `price: coverage.bookingPrice` (the credit's value), and no pending_payments row exists.
  - The reward is itself such a credit: `lesson_credits(value = new.price, teacher_id = new.teacher_id, source 'referral')`.
  - `referrals_insert_self` only requires `auth.uid() = referred_id`. Any account can name any referrer, at any time after signup, including mutual or chained referrals.
- Scenario:
  1. The attacker makes accounts A1..An. Each A(k) inserts `referrals(referrer_id = A(k+1), referred_id = A(k))`.
  2. A1 pays for one regular lesson with teacher T (price P). A2 gets a credit worth P with T.
  3. A2 books a regular lesson with T using that credit. That is A2's first non-trial booking, so A3 gets a credit worth P. This repeats indefinitely.
  4. One card payment of P produces n lessons. Teacher earnings are computed from `bookings` rows, so a colluding T is paid for every lesson in the chain. The only cost per link is a new account with an email address.
- Fix:
  - Reward from the payment, not from the booking. Drop `armus_reward_referral` on bookings and fire when a card payment for a regular lesson succeeds (payment-callback sets `status='succeeded', booking_id` in one update, index.ts:490):
  ```sql
  drop trigger if exists armus_reward_referral on bookings;
  create or replace function public.armus_reward_referral_on_paid_lesson()
  returns trigger language plpgsql security definer set search_path = public as $$
  declare b record; v_referrer uuid;
  begin
    if new.credit_id is not null or coalesce(new.price, 0) <= 0 then return new; end if;
    select * into b from bookings where id = new.booking_id;
    if not found or b.type <> 'lesson' then return new; end if;
    update referrals set status = 'rewarded', rewarded_at = now(), rewarded_booking_id = b.id
      where referred_id = b.student_id and status = 'pending'
      returning referrer_id into v_referrer;
    if v_referrer is not null then
      insert into lesson_credits (student_id, teacher_id, teacher_name, source_booking_id, value, source)
      values (v_referrer, b.teacher_id, b.teacher_name, b.id, new.price, 'referral');
    end if;
    return new;
  end $$;
  create trigger pending_payments_reward_referral
    after update of status, booking_id on pending_payments for each row
    when (new.status = 'succeeded' and new.booking_id is not null
          and (old.status is distinct from 'succeeded' or old.booking_id is null))
    execute procedure public.armus_reward_referral_on_paid_lesson();
  ```
  - Also restrict who can file a referral. `created_at` has been locked since migration_124.
  ```sql
  drop policy "referrals_insert_self" on referrals;
  create policy "referrals_insert_self" on referrals for insert with check (
    auth.uid() = referred_id
    and exists (select 1 from profiles me where me.id = auth.uid() and me.created_at > now() - interval '1 day')
    and not exists (select 1 from referrals r where r.referrer_id = auth.uid() and r.referred_id = referrals.referrer_id));
  ```

### RPC-3: Login-throttle functions callable by anyone over PostgREST (no REVOKE)
- Severity / confidence: medium / high
- Where: `reserve_login_attempt(text)` and `resolve_login_attempt(uuid, boolean)`, schema.sql:4127-4176 (live migration_99.sql:42 and :72). There is no `revoke` in any migration. The table comment at schema.sql:4121-4123 says they are "never [called] directly by any client".
- Problem: both are SECURITY DEFINER and keep Postgres's default EXECUTE grant to PUBLIC, plus Supabase's default grants to anon and authenticated. Anyone can call `/rest/v1/rpc/reserve_login_attempt` and `/rest/v1/rpc/resolve_login_attempt`.
- Scenario:
  - (a) Lockout: an unauthenticated attacker posts `{"p_email":"teacher@example.com"}` to `rpc/reserve_login_attempt` six times every 15 minutes. login-with-throttle then returns 429 for that address, which is the only sign-in path for both the site (auth.js:96) and the app (mobile/lib/signin.ts:11). No password guessing is needed, and there is no GoTrue rate limit on this path, so thousands of addresses can be locked cheaply and indefinitely.
  - (b) Throttle reset: call `reserve_login_attempt(victim)` to get a fresh id, then `resolve_login_attempt(id, true)`. That deletes every failed attempt for the email, so a password-guessing run through login-with-throttle never hits the 6-attempt cap.
  - (c) Unbounded rows can be inserted into `login_attempts`.
  - Side note for whoever owns auth: login-with-throttle calls GoTrue `/auth/v1/token` with the public anon key, so that endpoint can also be hit directly. The throttle is only as strong as GoTrue's own limits.
- Fix:
  ```sql
  revoke all on function public.reserve_login_attempt(text) from public, anon, authenticated;
  revoke all on function public.resolve_login_attempt(uuid, boolean) from public, anon, authenticated;
  ```
  service_role keeps its explicit Supabase default grant, which is the role login-with-throttle uses.

### RPC-4: Relationship-probing helper functions callable by anyone with arbitrary ids
- Severity / confidence: low / high
- Where:
  - `teacher_may_contact_student(target_student_id, acting_teacher_id)`, schema.sql:1321-1340 (migration_90.sql:59)
  - `is_pair_blocked(p_teacher_id, p_student_id)`, schema.sql:3812-3823 (migration_101.sql:35)
  - `is_messageable_teacher(uuid)`, schema.sql:1297-1310 (migration_86.sql:26)
  - All are SECURITY DEFINER with no revoke.
- Problem: all three trust their id arguments and never compare them with `auth.uid()`. `teacher_may_contact_student` returns whether student S has ever booked teacher T. `is_pair_blocked` returns whether T blocked S, which defeats the stated design of `am_i_blocked_by` (schema.sql:3825-3827: "so one student can never use this to learn whether some OTHER student is blocked"). `is_messageable_teacher` reveals approved/banned state.
- Scenario: anyone, even signed out, calls `rpc/teacher_may_contact_student {"target_student_id": S, "acting_teacher_id": T}` and `rpc/is_pair_blocked`. Teacher ids are public (masked_profiles). A student id leaks through, for example, a shared referral link (`resolve_referral_code` returns the full uuid) or a conversation. The caller learns who takes lessons with whom and who was blocked.
- Fix: the functions are used inside RLS policies, so authenticated must keep EXECUTE. Bind them to the caller instead:
  ```sql
  -- teacher_may_contact_student: add to the WHERE
  ... and (acting_teacher_id = auth.uid() or public.is_admin())
  -- is_pair_blocked: add
  ... and (auth.uid() in (p_teacher_id, p_student_id) or public.is_admin())
  revoke execute on function public.teacher_may_contact_student(uuid, uuid), public.is_pair_blocked(uuid, uuid),
    public.is_messageable_teacher(uuid) from public, anon;
  grant execute on function public.teacher_may_contact_student(uuid, uuid), public.is_pair_blocked(uuid, uuid),
    public.is_messageable_teacher(uuid) to authenticated;
  ```
  Every policy that uses them already requires the caller to be one of the two parties.

### RPC-5: Overlap guard has no lock, so two concurrent bookings can double-book a teacher
- Severity / confidence: low-medium / high
- Where: `enforce_no_overlapping_bookings`, schema.sql:180-212 (live migration_137.sql:33)
- Problem:
  - The trigger does a plain `if exists (select ... overlapping)` with no `pg_advisory_xact_lock`.
  - Under READ COMMITTED, two inserts for overlapping but not identical slots (10:00 and 10:30, or a 25-minute trial and a 50-minute lesson) running at the same time each see no conflict, and both commit. The unique index only catches the exact (teacher, date, time) tuple.
  - The same race applies between `apply_booking_reschedule` (which locks only its own booking row, schema.sql:4594) and a concurrent new booking.
  - Compare `enforce_one_trial_per_teacher`, which takes an advisory lock for exactly this reason (schema.sql:4458).
- Scenario: two students finish iyzico checkouts for T at 10:00 and 10:30 within the same second. Both callbacks insert, both students are charged and booked, and T has two lessons at once. Afterwards one becomes a no-show report or a manual refund.
- Fix: add the lock after the cancelled check, and widen the date window so it also covers far-apart timezones:
  ```sql
  perform pg_advisory_xact_lock(hashtext('armus-teacher-slot:' || new.teacher_id));
  -- and: b.lesson_date between new.lesson_date - 2 and new.lesson_date + 2
  ```
  The current ±1-day window can miss an overlap when two bookings for the same teacher were snapshotted in time zones more than 24h apart (e.g. +14 vs -11).

### RPC-6: Public anti-abuse limits in DB functions are easy to defeat or turn into a DoS
- Severity / confidence: low / high
- Where:
  - `submit_level_test`, schema.sql:5797-5799 (migration_114.sql:50). Anon-callable.
  - `client_errors_recent_count` with policy `client_errors_insert_anyone`, schema.sql:2196-2216 (migration_76.sql:34).
- Problem:
  - `submit_level_test`'s limit is **global** (60 results per minute across all users). One anonymous script posting 60 per minute makes every real visitor's test fail with "too many level tests". At the same time, it injects 86k fake rows a day into `admin_growth_metrics` (level_tests).
  - The client_errors cap is per exact `(message, page_url)`, so changing one character of `message` gives unlimited anonymous inserts.
- Scenario: an anonymous `while true; POST rpc/submit_level_test` loop blocks the public level test for everyone. Another anonymous loop that varies `message` fills `client_errors` without limit.
- Fix:
  - Limit per caller IP. Add a `client_ip text` column filled from `public.armus_request_ip()` and check `count(*) where client_ip = armus_request_ip() and created_at > now() - interval '10 minutes' < 5`. Keep a much higher global ceiling only as a circuit breaker.
  - For client_errors, add a per-IP or per-`auth.uid()` count in `client_errors_recent_count`, alongside the per-message one.

### RPC-7: First-lesson feedback totals reveal how each new student answered
- Severity / confidence: low / high
- Where: `teacher_first_lesson_feedback(text)`, schema.sql:5916-5945 (migration_134.sql:86-115). Callable by anon and authenticated.
- Problem: once 3 answers exist, the function returns exact per-question counts on every call. The policy comment says "nobody else reads a single student's answers - not even the teacher", but any later single answer can be read by differencing the counts.
- Scenario: teacher T calls `rpc/teacher_first_lesson_feedback {"p_teacher_id": T}` before and after a new student's first lesson. The changes in `*_yes` and `*_n` are exactly that student's six answers.
- Fix: return only bucketed or rounded values, or recompute daily into a snapshot table. At minimum, only expose the numbers after N new answers since the last published snapshot.

## Checks with nothing found
- Check 1 (caller checks): every admin_* RPC (`admin_find_payments`, `admin_record_chargeback`, `admin_resolve_chargeback`, `admin_chargeback_evidence`, `admin_fraud_flags`, `admin_set_marketing_spend`, `admin_growth_metrics`, `admin_log_visit`) checks `public.is_admin()` before acting, and EXECUTE is revoked from anon.
- Check 1: every service-only definer function that takes a trusted id is revoked from public, anon and authenticated in its latest migration. That covers `mark_email_verified`, `claim_verification_send`, `refund_booking_to_credit`, `refund_teacher_no_show_lesson`, `refund_technical_issue_lesson`, `notify_teacher_no_show_refunds`, `notify_policy`, `apply_booking_reschedule`, `has_taken_trial`, `stranded_package_credits`, `stranded_lesson_credits`, `lesson_credit_is_stuck`, `expire_lesson_credits`, `bookings_paid_by`, `close_deleted_student_lessons`, `cancel_deleted_teacher_lessons` and `armus_trigger_headers`. No migration drops and re-creates any of them, which would reset the grants, and no function signature changed, so no unrevoked overloads are left behind.
- Check 1: the user-facing RPCs bind to `auth.uid()` rather than to arguments: `delete_message`, `lesson_heartbeat`, `register_expo_push_token`, `self_unhide_from_new_students`, `claim_level_test` (also needs the claim token), `my_stranded_*`, `my_withdrawable_packages`, `am_i_blocked_by`, `messages_under_rate_limit`, `is_chat_attachment_participant` and `conversation_previews` (security invoker, filtered on `auth.uid()`). `unregister_expo_push_token` (anon) needs the secret device token.
- Check 1: trigger functions (`enforce_*`, `handle_*`, `notify_*`, etc.) can't be called through /rpc, because Postgres refuses to call a trigger function directly.
- Check 2: all 80 SECURITY DEFINER functions pin `set search_path = public`. That includes the 7 bodies migration_124 re-executed, since `pg_get_functiondef` keeps the SET clause. The functions without search_path (`enforce_no_overlapping_bookings`, `enforce_no_contact_sharing`, `enforce_teacher_block`, `messages_not_deleted_on_insert`, `set_lesson_credit_expiry`, `short_display_name`) are SECURITY INVOKER, so there is no privilege to hijack. A temp-schema shadowing attack would need CREATE TEMP or DDL, which PostgREST and pg_graphql clients can't issue.
- Check 3: no callable function uses dynamic SQL. The only `EXECUTE`s are in one-off owner DO blocks (migration_115.sql:42 and migration_141.sql:54 use `format('%I')`; migration_124.sql:123 re-executes `pg_get_functiondef` output). `admin_find_payments` builds a LIKE pattern from admin input, but it is parameterised, so the only effect is that `%`/`_` act as wildcards, and it is admin-only. Edge functions build no string PostgREST filters (`.or()`/`.filter()` with interpolation).
- Check 4: clients can't set `armus.*` GUCs themselves. PostgREST only sets `request.*` settings, and `set_config` lives in pg_catalog, which isn't exposed. `armus.allow_email_change` is never set by app code. `armus.cancel_recount` is turned back off right after the recount. Trigger WHEN clauses (`profiles_notify_teacher_status_change`, `profiles_cancel_lessons_on_ban`, `profiles_forfeit_on_student_ban`, `bookings_enforce_teacher_cancel_limit`, `bookings_close_reschedule_requests`, `profiles_log_admin_rights`) can't be sidestepped from the client, because bookings has no client write policy and profiles is own-row only. `message_reactions_fill` derives `conversation_id` server-side before RLS WITH CHECK runs. `enforce_message_reply` checks that the replied-to message is in the same conversation. `enforce_attendance_report_update` freezes decided reports. Within one PostgREST statement, the flag in RPC-1 can't leak to client rows, because AFTER-row triggers run after all BEFORE-row guards.
- Check 4 (races): `enforce_one_trial_per_teacher`, `enforce_teacher_monthly_cancel_limit`, `claim_verification_send` and `reserve_login_attempt` serialize with advisory xact locks. The functions are volatile plpgsql, so the follow-up SELECT takes a fresh snapshot after the lock. The referral reward's `update ... where status = 'pending'` is single-shot under row locks.
- Check 5 (secrets): the trigger secret is read from Vault only by `armus_trigger_headers()`, which is revoked from public, anon and authenticated. All live notify_* bodies and the cron jobs (`armus-lesson-reminders`, `armus-review-reminders`, `armus-reconcile-payments`, `armus-daily-policies`) call it. migration_124's regex matched the exact literal format used in all 7 functions. The old literal that remains in migrations 65-112 is documented as burnt, and no edge function compares against it.
- Check 5: no view or function returns `calendar_token`, `referral_code`, `claim_token`, `iyzico_token`, verification codes or push credentials. masked_profiles and masked_reviews don't select them. `profiles_select_own` limits raw rows. `email_verifications`, `login_attempts` and `pending_payments` have RLS with no client policies. `level_test_results` is own/admin only. `resolve_referral_code` returns only the owner id for a known code (2^40 space, not enumerable). `admin_chargeback_evidence` strips `iyzico_token`.
- Check 5 caveat, not verifiable from the repo: pg_net keeps request headers, including the secret, in `net.http_request_queue` and `net._http_response`. Confirm on the live DB that anon and authenticated have no USAGE on schema `net` and that `net` isn't in PostgREST's exposed schemas.
- Other: `refund_booking_to_credit`, `cancel_banned_teacher_future_lessons`, `forfeit_banned_student`, `close_deleted_student_lessons`, `cancel_deleted_teacher_lessons`, `apply_booking_reschedule` and `handle_attendance_report_resolution` work in the booking's `teacher_timezone` consistently, and their refund branches are idempotent (status = 'used' / existing refund credit checks). I found no NULL-handling bugs beyond those listed above.
