# RLS audit: Supabase row-level security and table access

Scope: supabase/schema.sql plus the live migrations (1..141 in order, without 130 and 131). I worked out the live policy set by replaying every `create policy` and `drop policy` in that order (89 policies, and their bodies match schema.sql). I took each function from the latest migration that defines it.

## Findings

### RLS-1: `masked_profiles` is a security-definer view that can be written to: anyone can delete or change teacher profiles, and a user can make themselves admin and owner
- Severity / confidence: critical / high. The two runtime assumptions are explained below; check them with the queries at the end of this finding.
- Where: supabase/migration_133.sql:21-61 (live view; same as schema.sql:3561-3606); supabase/schema.sql:633-635 (`profiles_insert_own`); schema.sql:1000-1002 (`enforce_owner_lock`: `if auth.uid() is null then return new;`); schema.sql:4748-4752 (`enforce_policy_columns_lock`, same bypass).
- Problem:
  - `masked_profiles` is `select ... from public.profiles p where p.status = 'approved' or auth.uid() = p.id or public.is_admin() or exists(...)`. That is one base table, with no DISTINCT, GROUP BY, LIMIT, joins or aggregates, so Postgres treats it as an automatically updatable view. UPDATE and DELETE work on it, and so does UPDATE of every plain column: `id, photo_url, video_url, title, price, ..., availability_dates, is_online, timezone, is_banned, hidden_*, role, status, last_active_at`.
  - The view has no `security_invoker`, so the base table is reached as the view owner, who owns `profiles`. RLS is not applied. This is exactly how the view reads past RLS.
  - The migrations only ever run `grant select ... to anon, authenticated`. Nothing revokes write rights. No table in this project is ever explicitly granted to anon or authenticated, yet clients insert, update and delete on many of them (for example `blocked_students` delete and `teacher_notes` upsert). So the project runs on Supabase's default privileges (`GRANT ALL ON TABLES` in public to anon and authenticated), and those defaults cover views too. anon and authenticated therefore hold UPDATE and DELETE on the view.
  - The profile lock triggers are the only thing left. They do block the attendance, price and listing columns. But `availability_dates`, `timezone`, `is_online`, `last_active_at` and `status -> 'pending'` pass for anyone. Nothing at all guards DELETE.
- Scenario:
  1. **Mass delete (anon, no login).** `DELETE /rest/v1/masked_profiles?status=eq.approved` with the public anon key deletes every approved teacher's profile row. Every foreign key to `profiles` is ON DELETE CASCADE or SET NULL. So the teachers' conversations and messages, withdrawal requests (IBANs), support tickets, blocks, push tokens and teacher reports go with them. Their auth accounts remain, but the site and app no longer work for them.
  2. **Marketplace sabotage (anon).** `PATCH /rest/v1/masked_profiles?status=eq.approved&is_banned=eq.false {"status":"pending"}` takes every teacher off the marketplace. `is_messageable_teacher` and create-payment (`teacherProfile.status !== "approved"`, create-payment/index.ts:499) stop working for them. An admin would have to re-approve each one. Alternatively, `{"availability_dates": {...3am slots...}}` or `{"timezone": "Pacific/Kiritimati"}` changes what create-payment accepts as bookable (it reads `timezone, weekly_availability, availability_dates`, index.ts:495). Students then book times the teacher never offered, the teacher "no-shows", and the attendance penalties follow.
  3. **Privilege escalation to admin and owner (any signed-in user).** `DELETE /rest/v1/masked_profiles?id=eq.<my id>`: the user's own row is visible through `auth.uid() = p.id`, and profiles has no delete policy, but the view bypasses RLS. Then `POST /rest/v1/profiles {"id":"<my id>","email":"x@y","name":"A B","role":"teacher","is_admin":true,"is_owner":true,"status":"approved","email_verified":true}`. `profiles_insert_own` only checks `auth.uid() = id`, and every lock trigger on profiles is `before update`, so nothing checks an INSERT. `is_admin()` and `is_owner()` now return true. The user can read every email, phone, IBAN and message, approve teachers, grant admin to others and read the admin log.
- Fix:
  ```sql
  revoke insert, update, delete, truncate, references, trigger
    on public.masked_profiles, public.masked_reviews from public, anon, authenticated;
  -- profiles rows are only ever created by handle_new_user (security definer)
  drop policy if exists "profiles_insert_own" on public.profiles;
  -- and never accept privileged columns on a client insert
  create or replace function public.block_client_profile_insert() returns trigger
  language plpgsql as $$
  begin
    if current_user in ('anon', 'authenticated') then
      raise exception 'profile_insert_locked: profiles are created at signup only';
    end if;
    return new;
  end $$;
  create trigger profiles_block_client_insert before insert on public.profiles
    for each row execute procedure public.block_client_profile_insert();
  ```
  - Repeat the `revoke` after every future `create or replace view`.
  - To verify on the live database:
    - `select grantee, privilege_type from information_schema.role_table_grants where table_name='masked_profiles';`
    - `select pg_relation_is_updatable('public.masked_profiles'::regclass, true);` (a non-zero result means it can be written).

### RLS-2: Referral credits fund the next referral reward, so one payment buys an unlimited chain of free lessons that ARMUS pays teachers for
- Severity / confidence: high / high
- Where:
  - schema.sql:694-696 (`referrals_insert_self`: `with check (auth.uid() = referred_id)`)
  - supabase/migration_110.sql:286-321 (live `armus_reward_referral_on_first_real_booking`)
  - supabase/functions/create-payment/index.ts:298-311 (a credit with its own teacher covers any lesson at `value`) and :650-665 (the booking is inserted with `price: coverage.bookingPrice`)
  - bookings.js:199 (`if (booking.type !== "trial") return true;`: every regular lesson counts as teacher earnings)
- Problem:
  - The reward is meant to be gated on "a real (paid) booking" (migration_71.sql header: "a real booking costs the referred account real money").
  - The trigger only checks that this is the student's first non-trial booking. A booking paid entirely with a lesson credit counts, including a credit that came from a referral.
  - The referral credit is minted with `value = new.price` and the same teacher. So it pays in full for the next account's "first real lesson", which mints the next credit.
  - `referrals_insert_self` lets any account name any profile as its referrer, at any time.
- Scenario:
  1. A user (or a teacher running sock-puppet students) creates accounts S1..Sn. Each Sk inserts `referrals {referrer_id: Sk+1, referred_id: Sk}`.
  2. S1 pays for one regular lesson with teacher T, which credits S2 with a lesson worth the full price.
  3. S2 books a lesson with T using that credit (no charge). That is S2's first real booking, so S3 gets a credit. And so on.
  4. One card payment produces n-1 regular lessons. Each one counts as T's earnings in dashboard and admin, and ARMUS pays T for it with no money behind it. With a colluding or self-dealing teacher, this is a direct cash-out through `withdrawal_requests`.
- Fix:
  - Only money-funded bookings should reward. Have create-payment and payment-callback record how each booking was paid (for example `bookings.funded_by in ('card','package','credit')`). In the trigger: `if new.funded_by not in ('card','package') then return new; end if;`.
  - DB-only stop-gap, which breaks the chain:
    ```sql
    -- in armus_reward_referral_on_first_real_booking, after the trial check:
    if exists (select 1 from lesson_credits c
               where c.student_id = new.student_id and c.source = 'referral') then
      return new;
    end if;
    ```
  - Also restrict who can claim a referrer:
    ```sql
    drop policy "referrals_insert_self" on referrals;
    create policy "referrals_insert_self" on referrals for insert with check (
      auth.uid() = referred_id and status = 'pending'
      and rewarded_booking_id is null and rewarded_at is null
      and (select p.created_at from profiles p where p.id = auth.uid()) > now() - interval '1 day'
      and not exists (select 1 from bookings b where b.student_id = auth.uid()));
    ```

### RLS-3: The trusted bypass flag `armus.attendance_system_update` stays on for the rest of the transaction, which defeats every profile lock (via pg_graphql)
- Severity / confidence: high / medium. This depends on pg_graphql being enabled on the project, which I can't see from the repo.
- Where:
  - supabase/migration_140.sql:70-74: `handle_attendance_report_resolution` calls `set_config('armus.attendance_system_update','on',true)` on any status change, including the teacher's own open→explained update.
  - migration_112.sql:278: `handle_new_attendance_report`, on a student's no_show insert.
  - migration_121.sql:111: `self_unhide_from_new_students`.
  - None of these reset the flag. The readers are migration_104.sql:82-84 (`enforce_teacher_profile_lock` returns early) and migration_124.sql (`enforce_policy_columns_lock`).
- Problem:
  - `set_config(..., true)` lasts until the transaction ends, not until the function returns. Only the functions' own `SET search_path` is restored.
  - Over PostgREST one request is one statement, so the flag can't be reused. But a Supabase GraphQL request (`/graphql/v1`) is a single `graphql.resolve()` call, so all of its mutations share one transaction.
  - The developers already reset a flag this way in count_block_cancellations_on_unblock (`armus.cancel_recount` 'on' then 'off') and in the migration_121.sql:61-70 data fix. They did not do it here.
- Scenario:
  - A teacher with any open attendance report sends one GraphQL request. The first mutation is `updateattendance_reportsCollection(set:{status:"explained", teacher_explanation:"..."})`, which sets the flag. The second is `updateprofilesCollection(filter:{id:{eq:me}}, set:{is_banned:false, hidden_until:null, hidden_from_new_students:false, price:..., status:"approved", email:"..."})`, and both lock triggers wave it through. The teacher can lift their own ban or hide, change their price without approval, or redirect notification email. Only is_admin and is_owner stay safe, because `enforce_owner_lock` ignores the flag.
  - A student can do the same after a valid no_show insert: clear `account_locked` (a chargeback lock), or set `role:'teacher', status:'approved'` and become a teacher without vetting.
- Fix:
  - In `handle_new_attendance_report` and `self_unhide_from_new_students`, add `perform set_config('armus.attendance_system_update', 'off', true);` right after their `update profiles`.
  - In `handle_attendance_report_resolution`, do the same before every `return new` (or set it on and off around each `update profiles`).
  - If GraphQL is not used, `drop extension pg_graphql;`. Check whether it is installed with `select extname from pg_extension where extname='pg_graphql'`.

### RLS-4: Clients set `messages.created_at`, `read_at` and `edited_at` themselves, which bypasses the 120/hour cap (email and push flood) and the 15-minute edit window
- Severity / confidence: medium / high
- Where:
  - schema.sql:1407-1420 (`messages_insert_own` doesn't constrain those columns)
  - schema.sql:1393-1405 (`messages_under_rate_limit` counts `m2.created_at > now() - interval '1 hour'`)
  - schema.sql:1239-1247 (the insert trigger only resets `deleted_at`)
  - schema.sql:1540 (edit window based on `old.created_at`)
  - schema.sql:1952-1978 (an email and a push for every insert); send-message-notification/index.ts:24-29 ("no debounce")
  - mesajlar.html:1856 (the "(düzenlendi)" tag comes from `edited_at`)
- Problem: There are no column grants and no BEFORE INSERT normalisation, so the sender controls these timestamps.
- Scenario:
  1. A student opens a conversation with any approved teacher (allowed without a booking). They then loop `insert messages {conversation_id, sender_id: me, body: "x", created_at: "2000-01-01"}`. The messages never count toward the limit, so there is unlimited email (Resend) and push to the teacher. This also drains the shared Resend quota that signup verification emails depend on.
  2. `created_at: "2099-01-01"` makes the message editable forever, and pins it as the conversation preview (`conversation_previews` orders by created_at).
  3. `read_at: now()` on insert means the message never raises the recipient's unread count.
  4. After an edit, the sender can `PATCH {edited_at: null}` and the "(düzenlendi)" tag disappears. The edit trigger only checks body and attachment. The recipient can likewise set `edited_at` on the sender's message.
- Fix:
  ```sql
  create or replace function public.messages_not_deleted_on_insert() returns trigger language plpgsql as $$
  begin
    new.deleted_at := null; new.created_at := now(); new.read_at := null;
    new.edited_at := null; new.corrected_of_id := null;
    return new;
  end $$;
  ```
  - In `enforce_message_edit_rules`, before the `-- editing` block: raise if `new.edited_at is distinct from old.edited_at` and neither body nor attachment changed.
  - Also raise if `new.read_at is distinct from old.read_at and auth.uid() = old.sender_id`.

### RLS-5: Teachers can rewrite `blocked_students.blocked_at` and `student_id`, which bypasses the 3-per-month cancellation cap
- Severity / confidence: medium / high
- Where:
  - schema.sql:3769-3772 (`blocked_students_write_own`: `for all ... with check (auth.uid() = teacher_id)`)
  - schema.sql:4883-4908 (`count_block_cancellations_on_unblock`: `if old.blocked_at < now() - interval '30 days' then return old;` and `... cancelled_at >= old.blocked_at - interval '5 minutes'`)
  - supabase/functions/cancel-booking/index.ts:262-273 (cancelling a blocked student's lessons sets `counts_as_teacher_cancel = false`)
- Problem: Cancelling a blocked student's lessons doesn't count toward the cap. That cancellation is only counted again on unblock, and the count uses `blocked_at`, a value the teacher controls.
- Scenario:
  1. A teacher at their limit blocks student X (teacher-blocks.js) and cancels X's lessons. They aren't counted.
  2. The teacher sends `PATCH blocked_students?id=eq.<row> {"blocked_at":"2000-01-01"}` (or changes `student_id` to someone else), then deletes the row.
  3. The trigger returns early, so none of those cancellations are ever counted. The teacher can repeat this with any student.
  - Side effect: `stranded_lesson_credits` uses `bs.blocked_at` as `stuck_since`, so a backdated block also makes a student's credits refundable to card 30 days early.
- Fix:
  ```sql
  create or replace function public.blocked_students_lock() returns trigger language plpgsql as $$
  begin
    if tg_op = 'INSERT' then new.blocked_at := now(); return new; end if;
    if new.teacher_id is distinct from old.teacher_id or new.student_id is distinct from old.student_id
       or new.blocked_at is distinct from old.blocked_at then
      raise exception 'block_locked: only the reason can change';
    end if;
    return new;
  end $$;
  create trigger blocked_students_lock before insert or update on public.blocked_students
    for each row execute procedure public.blocked_students_lock();
  ```

### RLS-6: A student's attendance report can carry a fake "teacher explanation" and a chosen `created_at`
- Severity / confidence: medium / high
- Where:
  - migration_140.sql (live `attendance_reports_insert_own_student`, same as schema.sql:2501-2518). It pins only `status='open'` and `not false_report`.
  - admin.html:4866-4868 shows "Öğretmenin açıklaması: ${r.teacherExplanation}" whatever the status.
  - migration_140.sql:146 (`created_at >= now() - interval '30 days'`) and :229/:243 (the late-report month comes from `new.created_at`).
- Problem: On insert, the student can fill `teacher_explanation`, `explained_at`, `resolved_at`, `resolved_by` and `created_at`.
- Scenario:
  - A student files a no_show report on a lesson that actually happened, with `teacher_explanation: "Evet derse giremedim, özür dilerim, iade yapılabilir"`. The admin panel shows this as the teacher's own explanation. If the teacher doesn't overwrite it, the admin upholds the report. The student gets the lesson back as a credit (refund_teacher_no_show_lesson), and the teacher is hidden or penalised.
  - A `created_at` in the future (for example 2030) makes an upheld no-show count in every "3 in 30 days" window for years. Each later upheld no-show then gives a 14-day hide from everyone and a ban suggestion. A backdated late report is counted in a different month's 5% check.
- Fix:
  ```sql
  create or replace function public.attendance_reports_stamp_insert() returns trigger language plpgsql as $$
  begin
    new.created_at := now(); new.teacher_explanation := null; new.explained_at := null;
    new.resolved_at := null; new.resolved_by := null;
    return new;
  end $$;
  create trigger attendance_reports_before_insert before insert on attendance_reports
    for each row execute procedure public.attendance_reports_stamp_insert();
  ```

### RLS-7: Some SECURITY DEFINER helpers meant for the service role can be called by anyone through RPC (login throttle, block lookups)
- Severity / confidence: low / high
- Where:
  - schema.sql:4127-4176 (`reserve_login_attempt` and `resolve_login_attempt`; there is no revoke, although the table comment says "only ever touched ... via the service-role client inside the login-with-throttle Edge Function")
  - schema.sql:3812-3823 (`is_pair_blocked`) and 3825-3836 (the comment says one student must never learn whether another is blocked)
  - schema.sql:1321-1340 (`teacher_may_contact_student`)
  - Postgres grants EXECUTE to PUBLIC by default, and these functions never revoke it.
- Scenario:
  - anon calls `rpc('reserve_login_attempt',{p_email})`, which returns the new row id, then `rpc('resolve_login_attempt',{p_id, p_succeeded:true})`. That deletes all failed attempts for the email, so the 6-per-15-minutes throttle in login-with-throttle can be reset at will. Calling `reserve_login_attempt` 6 times for a victim's email locks them out of the site login for 15 minutes, again and again. Each call also leaves a row behind.
  - `rpc('is_pair_blocked',{p_teacher_id, p_student_id})` and `rpc('teacher_may_contact_student',{target_student_id, acting_teacher_id})` reveal, for any IDs, whether a teacher blocked a student and whether a student ever booked a given teacher. For example, a teacher can find out which competitors their students also book.
- Fix:
  ```sql
  revoke all on function public.reserve_login_attempt(text) from public, anon, authenticated;
  revoke all on function public.resolve_login_attempt(uuid, boolean) from public, anon, authenticated;
  revoke all on function public.is_pair_blocked(uuid, uuid) from public, anon;
  revoke all on function public.teacher_may_contact_student(uuid, uuid) from public, anon;
  ```
  - authenticated still needs to call the last two from policies. So add `and auth.uid() in (p_teacher_id, p_student_id)` to `is_pair_blocked`, and `and auth.uid() = acting_teacher_id` to the booking branch of `teacher_may_contact_student`. Every policy already calls them with the caller as one of the parties.
  - Note: GoTrue's /token endpoint is reachable directly with the anon key anyway, so this throttle was never a hard limit.

### RLS-8: `contact_messages` takes direct anonymous inserts, which skips the contact form's IP limit and allows a spoofed `ip_address`
- Severity / confidence: low / high
- Where: schema.sql:2344-2346 (`contact_messages_insert_anyone ... with check (true)`); supabase/functions/send-contact-email/index.ts:104-112 (5 per hour per `ip_address`, counted on this same table).
- Problem: The edge function writes with the service role and doesn't need this policy.
- Scenario:
  - anon can insert unlimited rows straight into the admin contact inbox.
  - anon can insert 5 rows with `ip_address` set to a victim's (or a shared CGNAT, office or campus) IP and `created_at = now()`. The real contact form then returns 429 for that IP, again and again.
  - Similarly, `client_errors_insert_anyone` (schema.sql:2211-2216) throttles on `created_at`, which the client can backdate. It is also per message text, so the flood limit doesn't hold.
- Fix: `drop policy "contact_messages_insert_anyone" on contact_messages;`. For client_errors, add a BEFORE INSERT trigger that sets `new.created_at := now()`.

### RLS-9: Columns meant for admins can be filled in at insert time on report and queue tables
- Severity / confidence: low / high
- Where:
  - schema.sql:2395-2410 (`disputes_insert_own`: `status`, `admin_notes`, `resolved_at` are free; admin.html:5794 shows `admin_notes` pre-filled in the admin's own notes box)
  - schema.sql:3709-3716 (`withdrawal_requests_insert_own`: `admin_note`, `processed_at`, `processed_by` are free)
  - schema.sql:1783-1796 (`message_reports_insert_own`: `status`, `resolved_at`, `resolved_by` are free)
- Scenario: A reporter files a dispute with `admin_notes: "İade onaylandı - Ahmet (admin)"`. The next admin sees it in the notes field as an earlier admin's decision. A teacher's withdrawal request can arrive with `processed_by` set to a real admin's id.
- Fix:
  - On `disputes_insert_own`, add `and status = 'open' and admin_notes is null and resolved_at is null`.
  - On `withdrawal_requests_insert_own`, add `and admin_note is null and processed_at is null and processed_by is null`.
  - On `message_reports_insert_own`, add `and status = 'open' and resolved_at is null and resolved_by is null`.

### RLS-10: Students can read a teacher's full real name from `bookings` and `lesson_credits`, which defeats the name masking
- Severity / confidence: low / high
- Where:
  - schema.sql:1096-1098 (`bookings_select_participant`) and 465-467 (`lesson_credits_select_own`)
  - create-payment/index.ts:535-542, 656 (`teacher_name` is the real `profiles.name`)
  - schema.sql:757-758 (the referral credit copies `new.teacher_name`); `my_stranded_*_credits` return `max(c.teacher_name)`
- Problem:
  - masked_profiles exists so that "the raw API response" never carries a teacher's full name (schema.sql:3523-3532). But the raw rows a student can read store the full name, and the client only shortens it when rendering (my-lessons.html:998).
  - For bookings this matters little, because contact sharing unlocks after a booking anyway. But a referral credit gives the referrer the full name of a teacher they have never booked.
- Fix: Store `public.short_display_name(teacher_name)` in a separate column (for example `teacher_display_name`) and serve student-facing reads from that, or through a masked view. Alternatively, accept this explicitly for booked pairs and mask `teacher_name` on referral-sourced credits.

## Checks with nothing found
- Check 1: every table in public has RLS enabled. That is 38 live tables. `wallet_transactions` and `wallet_topups` were dropped in migration_39. No migration disables or no-forces RLS.
- Tables with RLS on and zero client policies on purpose, all reached only through the service role or SECURITY DEFINER functions: pending_payments, email_verifications, login_attempts, plus write access to sign_in_events, site_chat_logs, marketing_spend, reschedule_requests and lesson_presence.
- Live policy set from the migrations = schema.sql: 89 policies, identical bodies. The only extra in schema.sql is the base-schema `profiles_insert_own`.
- SELECT on the raw tables:
  - profiles: own row or admin only. Email, phone, certificate and IBAN are not reachable on the raw table. The old public and conversation-partner policies are gone (migration_67/70).
  - bookings, reschedule_requests, lesson_presence: participants or admin.
  - conversations, messages, message_reactions: participants or admin. `message_edit_history`: admin only.
  - lesson_credits: the student, the teacher, or admin.
  - withdrawal_requests and support tickets: the owner or admin.
  - attendance_reports: the two parties or admin.
  - teacher_reports and message_reports: the reporter or admin. The teacher cannot see them.
  - teacher_notes: own only.
  - level_test_results and first_lesson_feedback: own or admin. Teachers only get aggregates, with at least 3 answers.
  - contact_messages, newsletter_subscribers, client_errors, site_chat_logs, sign_in_events, marketing_spend: admin only. `admin_actions`: owner only.
  - expo_push_tokens and push_subscriptions: own only.
  - site_settings: public, but it only holds the announcement and feature flags.
- Profile lock trigger column coverage (enforce_teacher_profile_lock m104, enforce_owner_lock m116, enforce_policy_columns_lock m124):
  - Locked: is_admin, is_owner, role, email, email_verified, status (a user can only move it to 'pending'), all 11 attendance and trial-ladder columns, ban_suggested_at, account_locked, account_locked_reason, account_locked_at, referral_code, created_at, plus the approved teacher's listing and application fields. pending_changes keys are allowlisted, and banned rows are frozen.
  - Unlocked: name, city, timezone, is_online, last_active_at, income_goal, weekly_lesson_goal, availability_dates, calendar_token, applied_at. These are self-service by design (settings.html, dashboard.html). This holds only for the owner of the row; see RLS-1 for other people's rows.
- No `user_metadata` or `app_metadata` value is ever used for authorisation. handle_new_user only accepts role 'student' or 'teacher'.
- bookings has no client INSERT, UPDATE or DELETE policy. So status, refunded, late_cancel, payout_hold, teacher_no_show, technical_issue, counts_as_teacher_cancel, cancel_weight and price can only be written by the service role or SECURITY DEFINER functions.
- lesson_credits and pending_payments have no client write policies, so a credit's value and status can't be changed by a client.
- reviews:
  - Insert is pinned to the student's own non-cancelled, already-due booking, the matching teacher and the student's own name.
  - There are no update or delete policies.
  - Rating and count come from an aggregate function only.
- Check 4, DELETE:
  - No delete policy exists on profiles, bookings, reviews, conversations, lesson_credits, disputes, any report table, withdrawals or support tickets. (The view in RLS-1 is the exception.)
  - Messages are deleted only through `delete_message()`, by the sender, and the trigger also enforces sender-only.
  - The delete policies that do exist only reach the user's own rows: vocab_entries, confidence_checkins, message_reactions, push_subscriptions, expo_push_tokens, teacher_notes, blocked_students.
- messages UPDATE: sender_id, conversation_id, created_at, corrected_of_id and reply_to_id are locked. Body and attachment edits are sender-only. Delete is sender-only and a deleted message stays frozen.
- conversations INSERT: a student can only start one with an approved, non-banned teacher. A teacher can only start one with a student they have booked. Blocks are respected.
- masked_reviews:
  - It joins, so it can't be written to.
  - booking_id and student_id are hidden from non-participants, and the name is masked.
  - The base reviews table is closed to everyone else, so the masking can't be bypassed through it.
  - The extra columns (student_country, student_lessons, last lesson, goal) were added on purpose in migration_135/136.
- masked_profiles columns: no email, phone, certificate, IBAN, calendar_token or pending_changes. Country is only shown for teachers. The base table can't be read around it. (The write problem is RLS-1.)
- Admin RPCs (`admin_*`) all check `is_admin()` first. Every other SECURITY DEFINER function that should be service-role-only is revoked from anon and authenticated (refund_*, has_taken_trial, stranded_*, apply_booking_reschedule, notify_*, mark_email_verified, claim_verification_send, armus_trigger_headers, bookings_paid_by, expire_lesson_credits, close/cancel_deleted_*), apart from the ones in RLS-7.
- The other bypass flags are not reachable by clients: mark_email_verified is service role only, sync_profile_email is an auth.users trigger, and block_email_change is SQL editor only.
- Storage:
  - teacher-uploads: insert only into the user's own `<uid>/` folder; update, delete and list are owner or admin only.
  - chat-attachments: list is limited to participants. Insert isn't limited by path, but `enforce_no_contact_sharing` only accepts an attachment_url inside that conversation's own folder. I found no concrete exploit beyond free file hosting of the allowed MIME types.
- Client write calls in the site and app (38 table/operation pairs) all have a matching policy. The admin-only updates (disputes, message_reports, teacher_reports, withdrawal_requests) are only made from admin.html. The newsletter upsert uses `ignoreDuplicates`, so the missing update policy doesn't matter.
