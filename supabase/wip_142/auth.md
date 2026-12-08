## Findings

### AUTH-1: An approved teacher can swap their reviewed photo, intro video or certificate without review (Storage overwrite or an external URL)
- Severity / confidence: medium / high
- Where: supabase/migration_52.sql:27-31 (the live UPDATE policy on teacher-uploads); apply-teacher.html:1312, settings.html:1017, mobile/lib/profile.ts:68 (`upsert: true`); supabase/schema.sql:39,43,51 (URL checks); supabase/migration_104.sql:141-158 (application_locked)
- Problem: `application_locked` only stops `photo_url` / `video_url` / `certificate_file_url` from changing. The content behind each URL can still change:
  ```sql
  create policy "teacher_uploads_update_authenticated" on storage.objects for update to authenticated
    using (bucket_id = 'teacher-uploads' and auth.uid() = owner)
    with check (bucket_id = 'teacher-uploads' and auth.uid() = owner);
  ```
  The bucket is public, and the teacher owns the object their approved `photo_url` points to. They can overwrite it in place with `storage.from('teacher-uploads').upload(samePath, file, { upsert: true })` or `.update(samePath, file)`. They can also delete it, because the delete policy is also owner-only. Separately, the column checks only require `^https://` and no quote characters, so the URL can point to any host. An applicant who submits `photo_url`/`video_url` on their own server can change what it serves after approval.
- Scenario: A teacher is approved with a clean photo and intro video. They then upload a new video to the same `<uid>/video-<ts>.mp4` path with their WhatsApp number or Instagram handle on screen, or upload a forged certificate PDF over the reviewed one. Every marketplace visitor and the admin's "verified" record now show unreviewed content, and the profile row never changed. With an external URL, the teacher's server also receives the IP and user agent of every student who opens the marketplace.
- Fix:
  - Remove in-place overwrite. Every client already writes a fresh timestamped path, so drop `upsert: true` at the three call sites and drop the UPDATE policy.
  - Pin the media columns to the user's own folder in the project bucket.
  ```sql
  drop policy if exists "teacher_uploads_update_authenticated" on storage.objects;
  drop policy if exists "teacher_uploads_delete_authenticated" on storage.objects;
  create policy "teacher_uploads_delete_authenticated" on storage.objects for delete to authenticated
    using (bucket_id = 'teacher-uploads' and auth.uid() = owner
           and not exists (select 1 from public.profiles p where p.id = auth.uid() and p.status = 'approved'));
  alter table public.profiles add constraint profiles_media_in_own_folder check (
    (photo_url is null or photo_url like 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/teacher-uploads/' || id::text || '/%')
    and (video_url is null or video_url like 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/teacher-uploads/' || id::text || '/%')
    and (certificate_file_url is null or certificate_file_url like 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/teacher-uploads/' || id::text || '/%')
  ) not valid;
  ```
  - Postgres checks a NOT VALID constraint on every later UPDATE of a row. Before adding it, list and fix the rows that already break it (`select id from profiles where not (...)`). Otherwise those rows' timezone and presence writes start failing.
  - Related gap: approving an application (admin.html:3385, `{ status: 'approved' }`) is not tied to the version the admin looked at. A pending applicant can change fields between the admin loading the page and clicking approve. Guard the approve with `.eq('applied_at', user.applied_at)`, and have apply-teacher always rewrite `applied_at`.

### AUTH-2: An approved teacher can change their public name without review (the app's profile screen allows it)
- Severity / confidence: medium / high
- Where: supabase/migration_104.sql:129-158 (`name` is in neither lock list); mobile/app/profile/edit.tsx:189-194; supabase/migration_59.sql:24-26; supabase/migration_133.sql:28
- Problem: Neither approved-teacher lock in `enforce_teacher_profile_lock` (`profile_locked` and `application_locked`) covers `name`. The app's edit screen writes it for every role:
  ```ts
  const ok = await updateOwnProfile({ name: name.trim(), city: city.trim() || null, photo_url: nextPhotoUrl, ... });
  ```
  `short_display_name` returns a single-word name unchanged (`when array_length(...) < 2 then ... full_name`), and `masked_profiles` shows it to everyone. The app's two-word name pattern is client-side only.
- Scenario: An approved teacher calls `profiles.update({ name: 'wa.me/905321234567' })` directly, or renames themselves to another well-known teacher's name in the app. The marketplace card, teacher page and new bookings (`create-payment` copies `teacherProfile.name`) show it. No admin sees the change, which defeats the "only Ahmet Y." anti-disintermediation rule (auth.js:18-24).
- Fix: Add `name` to the approved-teacher lock and route renames through `pending_changes`. Also validate the shape in the database.
  ```sql
  -- in enforce_teacher_profile_lock, inside the old.status = 'approved' profile_locked block:
  --   or new.name is distinct from old.name
  -- and add 'name' to the pending_changes key allowlist
  alter table public.profiles add constraint profiles_name_two_words
    check (name ~ '^\S+(\s+\S+)+$' and name !~ '[0-9@/:]') not valid;
  ```
  In mobile/app/profile/edit.tsx, send `name` only for students, or send it into `pending_changes` for approved teachers.

### AUTH-3: A crafted `languages` value is hidden from the admin's review but applied on approve, and then breaks the marketplace and student dashboard for everyone
- Severity / confidence: medium / high
- Where: admin.html:3521-3523 (the review block only renders arrays), admin.html:3452,3470 (approve applies every key); supabase/migration_104.sql:161-168 (keys allowlisted, values unchecked); marketplace.js:64-66 and 217-223; student-dashboard.html:2379-2385; teachers.html:1694-1700
- Problem: The review block only renders `languages` when it is an array (`if (Array.isArray(pc.languages)) { ... }`). The approve handler then applies every key: `.update(approved ? { ...fieldsToApply, pending_changes: null } : ...)`. The same applies to a pending application, where `languagesLabel()` shows "—". Nothing in the database requires `languages` to be a JSON array. marketplace.js then does `profile.languages && profile.languages.length ? profile.languages.map(...)`, so a JSON string throws `TypeError: map is not a function` inside the un-caught `profilesRes.data.map(...)`.
- Scenario: An approved teacher writes `pending_changes = {"bio": "<new bio>", "languages": "English"}` through the API. The admin sees only the bio diff and clicks "Değişikliği Onayla". From then on:
  - `armusGetRegisteredTeachers` rejects for every visitor. teachers.html never adds real teachers and its loading note stays up.
  - student-dashboard.html's top-level `Promise.all` rejects, so the dashboard stops rendering for every student.
  - The teacher's own page breaks too.
  The site stays broken until someone edits the row in SQL.
- Fix: Enforce types in the database and render defensively.
  ```sql
  alter table public.profiles add constraint profiles_languages_is_array
    check (languages is null or jsonb_typeof(languages) = 'array') not valid;
  alter table public.profiles add constraint profiles_weekly_availability_is_array
    check (weekly_availability is null or jsonb_typeof(weekly_availability) = 'array') not valid;
  -- in enforce_teacher_profile_lock's pending_changes check, also reject:
  --   jsonb_typeof(new.pending_changes->'languages') not in ('array','null')
  --   jsonb_typeof(new.pending_changes->'weekly_availability') not in ('array','null')
  --   jsonb_typeof(new.pending_changes->'price') not in ('number','null')
  ```
  - marketplace.js:64: use `Array.isArray(profile.languages) && profile.languages.length`, as the app already does in mobile/lib/teachers.ts:77.
  - admin.html: render any key present in `pending_changes` that the review block does not show, and refuse to approve if one exists.

### AUTH-4: The login throttle can be bypassed, its RPCs are public, and anyone can lock any email out of login indefinitely
- Severity / confidence: medium / high
- Where: supabase/migration_99.sql:42-90 (no `revoke`); supabase/functions/login-with-throttle/index.ts:72-110; auth.js:88-111; mobile/lib/signin.ts:10-21
- Problem:
  1. The throttle sits only in front of the Edge Function. GoTrue's `/auth/v1/token?grant_type=password` stays callable with the public anon key (supabase-config.js:2), so password guessing just skips the function. Only Supabase's per-IP auth rate limit applies, and rotating IPs gets around it.
  2. `reserve_login_attempt(p_email)` and `resolve_login_attempt(p_id, p_succeeded)` are SECURITY DEFINER with no `revoke`, so anon can execute them through PostgREST by default. Other internal helpers, such as `claim_verification_send` and `mark_email_verified`, are explicitly revoked. `reserve_login_attempt` returns the new row id, and `resolve_login_attempt(id, true)` deletes every failed attempt for that email:
     ```sql
     if p_succeeded and target_email is not null then
       delete from login_attempts where email = target_email and succeeded = false and id <> p_id;
     ```
  3. Both the website and the app sign in only through this function.
- Scenario:
  - Bypass: an attacker brute-forces a teacher's password directly against GoTrue, or calls `rpc('reserve_login_attempt', {p_email})` then `rpc('resolve_login_attempt', {p_id, p_succeeded: true})` every 5 guesses to keep the counter at zero.
  - Lockout: an attacker calls `rpc('reserve_login_attempt', {p_email: 'teacher@x.com'})` 6 times every 15 minutes. That costs no GoTrue call and needs no password. The teacher gets "Çok fazla başarısız deneme" on both web and app indefinitely. The migration's assumption that the worst case is "wait 15 minutes" does not hold.
- Fix:
  ```sql
  revoke all on function public.reserve_login_attempt(text) from public, anon, authenticated;
  revoke all on function public.resolve_login_attempt(uuid, boolean) from public, anon, authenticated;
  ```
  - Key the counter on (email, client IP) as well as email. Let a successful login from a new IP through, and only count failures from that IP toward its own lockout.
  - The direct GoTrue path cannot be closed from this code. Enable Supabase Auth CAPTCHA (or a Before-Sign-In / password-verification-attempt auth hook that enforces the same counter), so the throttle applies to every password check, not just the Edge Function.

### AUTH-5: Email verification is only enforced in the browser and app, not by the database or Edge Functions
- Severity / confidence: medium / high
- Where: auth.js:310-342 and mobile/app/_layout.tsx:82-95 (client-only gates); supabase/migration_112.sql:729-742 (`messages_insert_own`); supabase/migration_101.sql:64-75 (`conversations_insert_participant`); supabase/migration_112.sql:706-722 (`enforce_student_can_book`); supabase/functions/create-payment/index.ts:377-381; supabase/functions/send-verification-email/index.ts:81
- Problem: Sign-up returns a live session immediately (auth.js:295-302 says "Confirm email" is off). `armusEnforceEmailVerification` and the app's `EmailVerificationGate` are redirects only. No RLS policy, trigger or Edge Function reads `email_verified`: the grep in supabase/functions finds it only in verify-email-code, and create-payment selects `is_banned, account_locked` only. The verification code also comes from `Math.random()`, which is not a cryptographically secure generator.
- Scenario:
  - A script signs up thousands of accounts with any address, including real people's emails it doesn't own. Each one calls PostgREST directly to open conversations with every approved teacher and send messages. `messages_under_rate_limit` is per account, so throwaway accounts multiply it.
  - The script can also pay and book through `create-payment`, sending booking emails to an inbox the user never proved they own.
  - It can file `referrals` rows pointing at a main account, so each sock puppet's first paid lesson earns the main account a free lesson.
  - The victim whose address was used finds it already registered.
- Fix: Add one helper and require it wherever the client gate is meant to apply.
  ```sql
  create or replace function public.email_ok(p_uid uuid) returns boolean language sql stable security definer set search_path = public as $$
    select coalesce((select email_verified or created_at < '2026-09-29' from profiles where id = p_uid), false);
  $$;
  -- add "and public.email_ok(auth.uid())" to messages_insert_own, conversations_insert_participant,
  -- referrals_insert_self, reviews/attendance/dispute insert policies; in enforce_student_can_book:
  --   if not public.email_ok(new.student_id) then raise exception using errcode='AR008', message='email_not_verified'; end if;
  -- and in enforce_teacher_profile_lock: refuse new.status = 'pending' unless public.email_ok(new.id)
  ```
  - In create-payment, select `email_verified, created_at` and refuse unverified non-grandfathered accounts.
  - In send-verification-email, generate the code with `crypto.getRandomValues`, and return early when the account is already verified.

### AUTH-6: A banned or chargeback-locked user can delete their account and re-register with the same email, and deletion wipes payment and attendance evidence
- Severity / confidence: medium / high
- Where: supabase/functions/delete-account/index.ts:237-321 (no ban or lock check); supabase/schema.sql:236 (`pending_payments.student_id ... on delete cascade`), :2436 (`attendance_reports.student_id ... cascade`), :4784 (`lesson_presence.user_id ... cascade`); supabase/migration_112.sql:882 (chargeback sets `account_locked`)
- Problem: delete-account only needs a valid JWT. It hard-deletes `auth.users`, which frees the email address. The cascade removes the student's `pending_payments`, the source for `admin_find_payments` and `admin_chargeback_evidence`. It also removes their `lesson_presence` heartbeats and their `attendance_reports`, including upheld no-shows that count toward a teacher's 10-strike ban.
- Scenario:
  - A student files a bank chargeback after taking the lesson. `admin_record_chargeback` locks the account.
  - The student deletes the account. The payment row and presence evidence ARMUS needs to dispute the chargeback are gone.
  - The student signs up again with the same address and books, because `is_banned` and `account_locked` are false on the new row.
  - A teacher banned for 10 no-shows can do the same and re-apply as a fresh applicant, with no history visible to the admin.
- Fix:
  - In delete-account, after `getUser()`, read `is_banned, account_locked` and refuse with "Hesabın kapatıldı/kilitli; silme talebi için bize ulaş". An admin then handles deletion and keeps what the law requires.
  - Keep financial and evidence rows (accounting retention is a legal basis that overrides an erasure request) by dropping the cascades the same way migration_141 did for bookings:
  ```sql
  -- pending_payments.student_id, lesson_presence.user_id, attendance_reports.student_id:
  -- drop the FK (or make it ON DELETE SET NULL after dropping NOT NULL) and anonymise names instead
  create table if not exists public.closed_account_emails (email_hash text primary key, reason text, closed_at timestamptz default now());
  -- delete-account inserts sha256(lower(email)) when is_banned/account_locked; handle_new_user (or a
  -- before-user-created auth hook) refuses a signup whose email hash is listed
  ```

### AUTH-7: delete-account deletes the user's files before the steps that can still fail
- Severity / confidence: low / high
- Where: supabase/functions/delete-account/index.ts:263-283 (Storage objects removed first), :291-305 and :307-311 (can return 500 afterwards)
- Problem: Every `teacher-uploads` and `chat-attachments` object owned by the user is removed first. Then `cancel_deleted_teacher_lessons` / `close_deleted_student_lessons` and `auth.admin.deleteUser` run, and any of them can fail and return "Hesap silinemedi" with the account still alive.
- Scenario: An approved teacher taps "Hesabımı Sil" and the cancel RPC fails, for example on a lock timeout. The account stays live, but its photo, intro video, certificate and sent chat attachments are gone. The marketplace shows broken media, and `application_locked` stops the teacher re-uploading.
- Fix: Move the Storage loop after a successful `deleteUser`. List the object names first, while `owner` still matches, and remove them by name afterwards.

### AUTH-8: Website sign-out leaves the previous account's browser push and favorites in place
- Severity / confidence: low / high
- Where: auth.js:113-115 (`armusSignOut` only calls `auth.signOut()`); push-notifications.js:66-71; supabase/functions/send-push-notification/index.ts:300-301,328-329; favorites.js:8-16
- Problem: The web-push subscription stays in `push_subscriptions` and the service worker stays subscribed after sign-out. Pushes include the student's name and the first 120 characters of each message (`body: message.body.slice(0, 120)`). Favorites use one unkeyed `armus_favorite_teachers` entry per browser. The app fixed both problems: it unregisters the push token on sign-out and keys favorites per user (mobile/lib/favorites.ts:11-35).
- Scenario: A teacher enables "Bildirimler" on a shared or family computer, signs out, and leaves. The next person using that browser keeps getting the teacher's booking notices with student names and message previews. A second student who signs in on the same browser sees, and edits, the first student's favourite teachers.
- Fix: In `armusSignOut`, before `auth.signOut()`, get the session user and the current subscription, delete the `push_subscriptions` row and call `subscription.unsubscribe()`. Key favorites as `armus_favorite_teachers:<uid>`, with the same migration of the legacy key the app does.

### AUTH-9: The admin audit log is written by the browser, so admin actions made through the API leave no trace
- Severity / confidence: low / high
- Where: admin.html:4286-4302 (`armusLogAdminAction` inserts after the action); supabase/schema.sql:2022-2024 (`admin_actions_insert_admin`); supabase/migration_115.sql:1-30
- Problem: Only `panel_enter` (`admin_log_visit`) and is_admin/is_owner changes (`log_admin_rights_change`) are logged by the database. Approvals, rejections, bans and unbans, pending-change approvals, withdrawal status changes and message reading are logged only if admin.html remembers to insert a row afterwards. migration_116 says the log exists "so the owners can see what the admins they appoint do".
- Scenario: A non-owner admin runs `armusAdminUpdateProfile(id, { is_banned: false })` from the console to unban a friend, or approves their own teacher application. They can also approve a pending change or mark a withdrawal paid with a direct `.update()`. The owners' log shows nothing.
- Fix: Log in the database with AFTER UPDATE triggers on the admin-relevant tables. Example for profiles:
  ```sql
  create or replace function public.log_admin_profile_change() returns trigger language plpgsql security definer set search_path = public as $$
  begin
    if auth.uid() is not null and auth.uid() <> new.id and public.is_admin() then
      insert into admin_actions (admin_id, action, target_type, target_id, target_label, details)
      values (auth.uid(), 'profile_update', 'profile', new.id::text, new.name,
              left((select string_agg(key, ',') from jsonb_each(to_jsonb(new)) n
                    where n.value is distinct from to_jsonb(old)->n.key), 500));
    end if;
    return new;
  end $$;
  create trigger profiles_log_admin_change after update on profiles for each row execute procedure public.log_admin_profile_change();
  ```
  Add the same trigger on withdrawal_requests, disputes, attendance_reports, message_reports and teacher_reports.

### AUTH-10: "Admins can't change their password" is enforced only in the UI
- Severity / confidence: low / high
- Where: admin.html:2429-2430,6931-6937; mobile/app/settings/account.tsx:30-32; mobile/app/settings/password.tsx:13-15; auth.js:127-129; sifre-sifirla.html:382
- Problem: The owner-only password rule removes buttons and nothing else. `supabase.auth.updateUser({ password })` works for any session. The public reset page (sifre-sifirla, "Şifremi unuttum") is not restricted at all.
- Scenario: An admin whose credentials the owners issued uses "Şifremi unuttum" or the console to set their own password. The owners lose the ability to sign in to that account, the control this rule exists for. The log records nothing (AUTH-9).
- Fix: Enforce the rule in Supabase Auth with a "Password Verification / custom access" auth hook, or a trigger on `auth.users` that refuses an `encrypted_password` change when the profile is `is_admin and not is_owner` and `auth.uid()` is set. If the rule isn't actually needed, drop the UI-only claim.

### AUTH-11: `profiles_insert_own` lets a user insert their own profile row with any `is_admin`, `is_owner` or `status`
- Severity / confidence: low / medium
- Where: supabase/schema.sql:633-635; every lock trigger is `before update` only (schema.sql:957,982,1027; migration_112.sql:139; migration_116.sql:78; migration_121.sql:52)
- Problem: The policy is `create policy "profiles_insert_own" on profiles for insert with check (auth.uid() = id);`, and no trigger guards INSERT. Today `handle_new_user` always creates the row in the same transaction, so a normal account cannot hit this. Any `auth.users` row that lacks a profile can, for example one from before migration_9 or one whose profile was removed by hand. The comment in verify-email-code (index.ts:111-114) contemplates exactly that case.
- Scenario: For such an account, `from('profiles').insert({ id: uid, email, name: 'x', role: 'teacher', is_admin: true, is_owner: true, status: 'approved', email_verified: true })` gives full admin and owner rights.
- Fix:
  ```sql
  drop policy if exists "profiles_insert_own" on profiles;   -- handle_new_user is the only writer
  ```
  If the policy must stay, add `with check (auth.uid() = id and not is_admin and not is_owner and status is null and not email_verified and not coalesce(is_banned,false))`.

### AUTH-12: Banned or locked students can still post reviews and file no-show reports, which hide teachers
- Severity / confidence: low / high
- Where: supabase/migration_83.sql:23-35 (`reviews` insert); supabase/migration_112.sql:242-259 (`attendance_reports_insert_own_student`) and :264-280 (`handle_new_attendance_report` hides the teacher)
- Problem: Neither policy checks `is_banned` or `account_locked`. The ban trigger only cancels future lessons (migration_112.sql:758-764), so past lessons and a lesson that ended in the last 24 hours stay eligible.
- Scenario: A student banned for abuse posts 1-star reviews on every teacher they had a lesson with. Within 24 hours of a lesson, they file a no-show report, and the teacher is immediately hidden from new students until an admin reviews it.
- Fix: Add `and coalesce((select is_banned or account_locked from profiles where id = auth.uid()), false) = false` to both insert policies, and to `disputes_insert` and `teacher_reports` insert.

### AUTH-13: Account enumeration is still possible through the raw sign-up API
- Severity / confidence: low / medium
- Where: register.html:536-544 and mobile/app/(auth)/register.tsx:71-75 (UI masks the error); auth.js:73-79 (`auth.signUp`)
- Problem: The pages show one generic message, but the sign-up call goes straight to GoTrue with the public key. Confirm-email is off, so GoTrue answers an existing address with 422 `user_already_exists` and a new address with a session. Login, reset and the throttle do not leak in this way.
- Scenario: `POST /auth/v1/signup {email: 'x@y.com', password: ...}` tells anyone whether x@y.com has an ARMUS account. That reveals, for example, whether a named person is a teacher or student here. For a new address, it also creates a junk account under that person's email (see AUTH-5).
- Fix: Turn on "Confirm email" in Supabase Auth. GoTrue then returns an obfuscated user for existing emails, and the 6-digit code flow becomes the real confirmation. Otherwise put sign-up behind an Edge Function that always returns the same response, and enable CAPTCHA for sign-up.

### AUTH-14: No record of consent is kept; the teacher-application consent checkbox is client-side only
- Severity / confidence: low / high
- Where: apply-teacher.html:1707-1710 (checkbox checked only in JS) and :1788-1814 (the saved fields include no consent); register.html:391-395; mobile/app/(auth)/signup-options.tsx:39
- Problem: Sign-up relies on "by creating an account you accept". The application's explicit-consent box (`applyConsent`) is never sent or stored. Nothing in the schema records when, or to which text version, a user agreed. Any client that calls `profiles.update({... status: 'pending'})`, including an older app build or a script, submits an application with phone, certificate and video data and no consent.
- Scenario: A teacher disputes the processing of their phone number or ID-bearing certificate. ARMUS cannot show that, when or to what that person consented, and KVKK puts that burden of proof on the data controller.
- Fix:
  ```sql
  alter table public.profiles add column if not exists terms_accepted_at timestamptz, add column if not exists terms_version text,
    add column if not exists application_consent_at timestamptz;
  -- handle_new_user: terms_accepted_at = now(), terms_version = new.raw_user_meta_data->>'terms_version'
  -- enforce_teacher_profile_lock: refuse new.status = 'pending' when new.application_consent_at is null
  ```
  apply-teacher.html sends `application_consent_at: new Date().toISOString()`, and both sign-up forms send `terms_version`.

### Outside this area (noticed in passing)
- `is_pair_blocked(uuid, uuid)` (supabase/migration_101.sql:35-46) has no `revoke`. Its own comment says it is "never exposed as its own RPC" because exposing it "would let anyone probe whether some OTHER student is blocked by a given teacher", yet anyone can call it through `/rest/v1/rpc/is_pair_blocked`. Fix: `revoke all on function public.is_pair_blocked(uuid, uuid) from public, anon, authenticated;`. RLS policies run as the table owner, so they still work.

## Checks with nothing found
- Sign-up `options.data`: `handle_new_user` (latest is migration_71) reads only name, role and city. `role` is limited to student/teacher by a check constraint. `status`, `is_admin`, `is_owner`, `email_verified` and `created_at` cannot be set at sign-up, so no route leads straight to admin or approved.
- Self-escalation by UPDATE: `enforce_teacher_profile_lock` (migration_104) blocks is_admin, role, email, email_verified and the attendance columns, and only lets `status` move to 'pending'. `enforce_policy_columns_lock` (migration_124) blocks account_locked, ban_suggested_at, referral_code and created_at, so the verification grandfather date can't be spoofed. `block_email_change` (migration_117) blocks email changes.
- Admin and owner escalation: `enforce_owner_lock` (migration_116) refuses any `is_owner` change from an API caller, any `is_admin` change by a non-owner, and any admin write to an owner's row. It runs as its own trigger, so the admin early-return in the other lock doesn't skip it.
- Admin RPCs (`admin_find_payments`, `admin_chargeback_evidence`, `admin_record_chargeback`, `admin_resolve_chargeback`, `admin_fraud_flags`, `admin_growth_metrics`, `admin_set_marketing_spend`, `admin_log_visit`) all start with `if not public.is_admin() then raise/return`.
- Admin table writes are enforced by `is_admin()` RLS: profiles (others' rows), withdrawal_requests, site_settings, testimonials, disputes, message_reports, teacher_reports and bookings delete. The admin log can be read only by owners and has no update or delete policy.
- pending_changes: the key allowlist, the database-stamped `submitted_at` (migration_121) and the admin's stale-click guard (admin.html:3468-3486) hold, apart from the value types in AUTH-3.
- Status transitions: an approved teacher can set only 'pending', which takes them off the marketplace (create-payment and `is_messageable_teacher` need 'approved') and needs full re-approval. Rejected to pending is the intended re-apply path. Unapproved teacher accounts can't open conversations.
- Banned users: profile writes (`banned_lock`), messages (`messages_insert_own`), new bookings (`enforce_student_can_book`, `enforce_teacher_not_banned`, create-payment) and being messaged are all blocked, apart from AUTH-12.
- Verification codes: 5 attempts per code with an atomic conditional claim, 10-minute expiry, a 45 s cooldown and 8 sends per day under an advisory lock (migration_78). `email_verifications` has RLS and no client policies. `mark_email_verified` and `claim_verification_send` are revoked from anon and authenticated. The email body HTML-escapes the name.
- Enumeration in the UI: login, reset and register show one message whatever the outcome, and the throttle's 429 comes back whether or not the email exists.
- Redirects: `armusSafeNextUrl` accepts same-origin http/https only. The app's `nextPath` accepts in-app paths only (no `//host`). Reset `redirectTo` is fixed to the site's own `/sifre-sifirla`. sifre-sifirla signs out (global scope) after the new password is set.
- App sessions: the session is stored encrypted under an AES key kept in SecureStore. Sign-out unregisters the Expo push token before `signOut`, and `releasePushToken` runs on any sign-out. `userIdRef` stops a late profile read landing on the next account. A notification tapped while signed out is dropped. Favorites are per user. The checkout reuse cache is keyed by student id. Lesson notes are keyed by booking id, and the only data the app persists, beyond what is listed, are the onboarding, language and seen-question flags.
- Website session cache: it is dropped on SIGNED_IN/SIGNED_OUT, and other tabs update through `onAuthStateChange`.
- `register_expo_push_token` requires a signed-in caller and a valid token format.
