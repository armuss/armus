# EDGE audit: Supabase Edge Functions (all except create-payment, payment-callback, package-credits)

Scope: calendar-feed, cancel-booking, delete-account, get-teacher-busy-times, login-with-throttle, notify-lessons-cancelled, policy-notices, reschedule-booking, send-contact-email, send-lesson-reminder, send-message-notification, send-push-notification, send-review-notification, send-review-reminder, send-teacher-status-email, send-verification-email, site-chat, system-status, verify-email-code. Static reading only. DB facts were checked against the latest migration that defines them (130/131 excluded).

Auth map, verified:
- Caller JWT, checked in code with `auth.getUser()`: cancel-booking, delete-account, reschedule-booking, send-verification-email, verify-email-code.
- Trigger/cron only, `if (!TRIGGER_SECRET || header !== TRIGGER_SECRET) 401`. An empty secret is refused. These are notify-lessons-cancelled, policy-notices, send-lesson-reminder, send-message-notification, send-push-notification, send-review-notification, send-review-reminder, send-teacher-status-email.
- Public by design: calendar-feed (teacher + token), get-teacher-busy-times, login-with-throttle, send-contact-email, site-chat, system-status.

## Findings

### EDGE-1: Anyone can lock any user out of signing in (login-with-throttle locks on email alone)
- Severity / confidence: medium / high
- Where: supabase/functions/login-with-throttle/index.ts:72-86. supabase/migration_99.sql `reserve_login_attempt` (`if recent_failures >= 6 then return null;`). auth.js:96-103 and mobile/lib/signin.ts:11 (the only sign-in path, with no fallback).
- Problem: the throttle counts failures per email only, from any source. Once 6 failures exist in 15 minutes, `reserve_login_attempt` returns null. The function then answers 429 **before** the password is checked:
  ```ts
  if (throttleWorking && !attemptId) {
    return jsonResponse({ error: "Çok fazla başarısız deneme yaptın. ..." }, 429);
  }
  ```
  The website and the app sign in only through this function, so the real owner with the correct password is refused too.
- Scenario: an attacker knows a teacher's or student's email, for example from a contact message or a shared class. They POST `{email: victim, password: "x", anon_key: <public key>}` to login-with-throttle 6 times, then once every ~2.5 minutes. When the oldest failure ages out, one more request gets a reservation and fails again. The victim cannot log in on the site or the app for as long as the attacker keeps going, for example right before a lesson. It is cheap and needs no account.
- Fix: do not hard-lock an email for every client. Key the lock on (email, client IP). Keep a separate per-IP cap across all emails. Make the per-email counter a CAPTCHA/slow-down signal, not a refusal. Sketch:
  ```sql
  alter table login_attempts add column if not exists ip text;
  create or replace function public.reserve_login_attempt(p_email text, p_ip text)
  returns uuid language plpgsql security definer set search_path = public as $$
  declare v_email text := lower(p_email); v_pair int; v_ip int; new_id uuid;
  begin
    perform pg_advisory_xact_lock(hashtext(v_email || '|' || coalesce(p_ip,'')));
    select count(*) into v_pair from login_attempts
      where email = v_email and ip is not distinct from p_ip and not succeeded
        and created_at > now() - interval '15 minutes';
    select count(*) into v_ip from login_attempts
      where ip = p_ip and not succeeded and created_at > now() - interval '15 minutes';
    if v_pair >= 6 or v_ip >= 30 then return null; end if;
    insert into login_attempts (email, ip, succeeded) values (v_email, p_ip, false) returning id into new_id;
    return new_id;
  end $$;
  revoke all on function public.reserve_login_attempt(text, text) from public, anon, authenticated;
  ```
  Pass the last `x-forwarded-for` entry, which the function already computes at line 114, as `p_ip`. Combine this with EDGE-2's CAPTCHA so that a distributed attacker on many IPs is slowed down without locking the owner out.

### EDGE-2: The login throttle is bypassable: GoTrue's password grant is directly reachable, and the function has no per-IP limit
- Severity / confidence: medium / high
- Where: supabase/functions/login-with-throttle/index.ts:90-97. supabase-config.js:2 (`ARMUS_SUPABASE_ANON_KEY = "sb_publishable_..."`, public).
- Problem: the function only wraps `POST {SUPABASE_URL}/auth/v1/token?grant_type=password`. That endpoint is still open to anyone who has the public key shipped in every page. Separately, the function itself limits per email only, so trying one password across many emails (password spraying) is unlimited. Medium-confidence infra note: the GoTrue call goes out from the Edge runtime and forwards no client IP. GoTrue's own per-IP sign-in limit therefore applies to the function's egress IP, not the user's.
- Scenario: credential stuffing. The attacker calls `/auth/v1/token?grant_type=password` directly with the public apikey, never touching `login_attempts`. Only Supabase's built-in per-IP auth rate limit applies. Or they spray `Armus2026!` against 10,000 emails through login-with-throttle: each email is under its 6-failure budget and nothing caps the source.
- Fix: turn on Supabase Auth CAPTCHA (Dashboard → Auth → Bot and Abuse Protection, Turnstile or hCaptcha). GoTrue then refuses a direct password grant without a valid token. Have the client send the token and forward it in the function's GoTrue body as `{ email, password, gotrue_meta_security: { captcha_token } }`. Tighten the Auth "sign-in" rate limit in the dashboard. If the plan allows, enforce the throttle inside GoTrue with the "Password verification attempt" Auth Hook instead of a wrapper that can be skipped. Add the per-IP cap from EDGE-1.

### EDGE-3: site-chat and send-contact-email per-IP limits can be beaten with concurrent requests (count first, insert later)
- Severity / confidence: medium (site-chat, paid API) / low (contact form); confidence high
- Where: site-chat/index.ts:134-142 (count), 151-164 (Anthropic call, takes seconds), 178-184 (the row that the count reads is inserted only now). send-contact-email/index.ts:104-112 (count), 114-123 (insert; on failure only logged, email still sent), 125-138.
- Problem: `count(...) >= 20` is read, then the slow Anthropic call runs, and only after it the `site_chat_logs` row is inserted. Every request in flight sees the same count. Nothing locks between check and insert. In send-contact-email the window is shorter, but the same race exists. A failed insert (lines 121-123) also means the email goes out uncounted.
- Scenario: from one IP, a script fires 1,000 parallel `site-chat` POSTs with 2,000-character messages. All of them pass the `< 20` check before any row exists, so 1,000 Anthropic calls are billed: Haiku with a ~2.5k-token system prompt and up to 500 output tokens. This repeats every hour per IP and multiplies across proxies. The same burst on send-contact-email floods the support inbox and burns the shared Resend quota, which the comment itself says verification emails depend on.
- Fix: reserve the slot atomically **before** the external call:
  ```sql
  create or replace function public.claim_ip_slot(p_kind text, p_ip text, p_limit int)
  returns boolean language plpgsql security definer set search_path = public as $$
  declare n int;
  begin
    perform pg_advisory_xact_lock(hashtext(p_kind || ':' || p_ip));
    if p_kind = 'chat' then
      select count(*) into n from site_chat_logs where ip_address = p_ip and created_at > now() - interval '1 hour';
      if n >= p_limit then return false; end if;
      insert into site_chat_logs (ip_address, message, reply) values (p_ip, '', '');  -- placeholder, updated later
    else
      select count(*) into n from contact_messages where ip_address = p_ip and created_at > now() - interval '1 hour';
      if n >= p_limit then return false; end if;
    end if;
    return true;
  end $$;
  revoke all on function public.claim_ip_slot(text, text, int) from public, anon, authenticated;
  ```
  For site-chat, have the function return the placeholder row id and `update` it with message, reply and session after the Anthropic call; filter placeholders out of the history query. For contact, do the insert inside the same locked function and refuse to send the email if the insert failed.

### EDGE-4: send-push-notification POSTs to any URL a user stores as their push "endpoint" (blind SSRF / reflection, unbounded fan-out)
- Severity / confidence: low / high
- Where: send-push-notification/index.ts:177-189 (`fetch(subscription.endpoint, { method: "POST", ... })`), 255-273. supabase/migration_98.sql `push_subscriptions` (`endpoint text not null unique`; insert policy only checks `auth.uid() = user_id`). No later migration adds a check.
- Problem: the endpoint is not validated against real push services, and there is no limit on subscriptions per user. Each notification for that user makes the function POST, with a signed VAPID JWT, to every stored URL in parallel.
- Scenario: a signed-in user inserts 5,000 rows through PostgREST, for example `endpoint = https://victim.example/?i=N` or an internal hostname, each with any valid P-256 `p256dh` and a 16-byte `auth`. Every message, lesson reminder or booking push addressed to them then makes Supabase's infrastructure send 5,000 POSTs to the target. That is traffic reflection from Supabase IPs, and it can also exhaust the function's wall-clock time so the user's real devices miss the notice. Non-2xx response bodies from the target are written to the function logs.
- Fix: enforce an allowlist both in the table and in `sendWebPush`:
  ```sql
  alter table push_subscriptions add constraint push_subscriptions_endpoint_host check (
    endpoint ~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)/'
  ) not valid;
  ```
  Then `alter table ... validate constraint` after cleaning up bad rows. Add a `before insert` trigger that refuses more than ~10 subscriptions per `user_id`. In the function, skip any `sub.endpoint` whose `new URL(...).hostname` is not in the same allowlist.

### EDGE-5: delete-account's storage cleanup most likely never runs (`.schema("storage")` is not exposed through PostgREST)
- Severity / confidence: medium (privacy: deleted users' photos, certificates and chat files stay public forever) / medium
- Where: delete-account/index.ts:263-283
  ```ts
  const { data: objects, error: listError } = await supabaseAdmin
    .schema("storage").from("objects").select("name").eq("bucket_id", bucket).eq("owner", user.id);
  if (listError) { console.error(...); continue; }
  ```
- Problem: supabase-js `.schema("storage")` goes through PostgREST, which serves only the schemas listed under "Exposed schemas". The default is `public` and `graphql_public`. Nothing in the repo (no config.toml, migration or doc) shows `storage` was exposed. If it was not, every call returns PGRST106, the loop `continue`s, and no file is removed. Since the failure is only logged, the account deletion still reports success. Both buckets are public, per the file's own header.
- Scenario: a teacher deletes their account under KVKK or Apple 5.1.1(v). Their ID/certificate scan and intro video under `teacher-uploads/<uid>/...` stay downloadable by URL forever. So do the student's chat voice notes and photos under `chat-attachments/<conversation>/<uid>-...`.
- Fix: do not depend on PostgREST exposing `storage`. Either add a service-role-only RPC:
  ```sql
  create or replace function public.storage_objects_owned_by(p_user uuid)
  returns table (bucket_id text, name text) language sql security definer set search_path = public, storage as $$
    select o.bucket_id, o.name from storage.objects o
    where o.bucket_id in ('teacher-uploads','chat-attachments')
      and (o.owner = p_user or o.owner_id = p_user::text);
  $$;
  revoke all on function public.storage_objects_owned_by(uuid) from public, anon, authenticated;
  ```
  and call `supabaseAdmin.rpc("storage_objects_owned_by", { p_user: user.id })`. Or use the Storage API with the known prefixes: `storage.from("teacher-uploads").list(user.id)`, and for each of the user's conversations `list(conversationId)` filtered to names starting with `${user.id}-`, which is the path format in messages.js:366 and mobile/lib/chatMedia.ts. Either way, do this before `deleteUser`, because conversations cascade away with the user.

### EDGE-6: delete-account leaves a teacher-role account's own lessons as a student booked with a ghost
- Severity / confidence: low / medium
- Where: delete-account/index.ts:285-305 (`if (isTeacher) { cancel_deleted_teacher_lessons } else { close_deleted_student_lessons }`). create-payment/index.ts (~line 400) refuses only booking oneself, not a teacher booking another teacher. supabase/migration_141.sql dropped the `bookings.student_id` FK, so these rows survive the delete.
- Problem: when the deleting user's role is `teacher`, only their teaching lessons are closed. Lessons they booked as a student with other teachers stay `confirmed`. They keep the real `student_name` instead of "Silinmiş hesap", and the other teacher gets no email or push.
- Scenario: teacher A has a paid lesson with teacher B next week and deletes the account. B's schedule still shows A's lesson by name. B waits in an empty class, and the 24-hour no-report rule treats it as held.
- Fix: run the student branch for every account. Call `upcomingLessonsByTeacher` and `close_deleted_student_lessons(user.id)` unconditionally, plus `cancel_deleted_teacher_lessons` when `isTeacher`, then send both notices.

### EDGE-7: calendar-feed silently drops lessons for busy teachers, and draws 25-minute trials as 50 minutes
- Severity / confidence: low / high
- Where: calendar-feed/index.ts:98-102 (`.select("*").eq("teacher_id", teacherId).neq("status", "cancelled")` with no date filter, order or limit). Lines 21 and 108 (`ARMUS_LESSON_MINUTES = 50` for every event). Lines 52-58.
- Problem: PostgREST caps unbounded responses at max-rows (1000 by default on Supabase), and without `order` the kept rows are arbitrary. get-teacher-busy-times:46-51 documents exactly this bug and fixes it there, but not here. Trials can be 25 minutes since migration_137. Also, `icsEscape` escapes `\n` but not `\r`. `student_name` comes from the student's own profile name, so a CR can land inside a SUMMARY line. Whether that splits the line depends on the calendar client; that part is medium confidence.
- Scenario: a teacher with more than 1000 past and future non-cancelled lessons subscribes. Some upcoming lessons are missing from Google Calendar, and they miss a lesson. A student's 25-minute trial blocks 50 minutes in the teacher's calendar.
- Fix: `.gte("lesson_date", new Date(Date.now() - 30*86400000).toISOString().slice(0,10)).order("lesson_date").limit(5000)`. Use `(Number(b.duration_minutes) || 50) * 60000`. Add `.replace(/\r/g, "")` to `icsEscape`.

### EDGE-8: Email verification codes come from Math.random
- Severity / confidence: low / medium
- Where: send-verification-email/index.ts:81 (`String(Math.floor(100000 + Math.random() * 900000))`)
- Problem: V8's `Math.random` (xorshift128+) is not a CSPRNG. Its state can be recovered from enough observed outputs from the same isolate. An attacker can see the outputs: every account they create receives codes, up to 8 a day. The 5-attempt and 8-a-day caps otherwise make guessing infeasible.
- Scenario: an attacker who signed up with someone else's address collects codes from their own accounts served by the same warm isolate. They predict the next codes and mark the other address `email_verified` without inbox access. Practical difficulty is high, hence low severity.
- Fix: `const n = crypto.getRandomValues(new Uint32Array(1))[0] % 900000; const code = String(100000 + n);`. The modulo bias is negligible; use rejection sampling for a perfect distribution.

### EDGE-9: Every copy of zonedTimeToUtc is one hour off for lessons near a DST change (non-Istanbul teachers)
- Severity / confidence: low / high (reproduced offline with node)
- Where: cancel-booking/index.ts:146-162, reschedule-booking/index.ts:70-86, send-lesson-reminder/index.ts:54-70, notify-lessons-cancelled/index.ts:69-85, delete-account/index.ts:75-91, calendar-feed/index.ts:29-45, policy-notices/index.ts:73-84 (same flaw, offset taken at the guess instant)
- Problem: the offset is taken at the "wall time read as UTC" instant, not at the real instant. When a transition falls between the two, the result is wrong by the DST shift. Reproduced:
  `2027-03-28 01:30 Europe/Berlin → 2027-03-27T23:30Z` (= 00:30 local, should be 00:30Z), and
  `2027-03-14 04:00 America/New_York → 09:00Z` (= 05:00 local, should be 08:00Z). New York is wrong for 03:00-06:59 local on spring-forward day.
- Scenario: a Berlin teacher has a 01:30 lesson on the spring-forward night. The 12-hour free-cancel window, "lesson already started", the calendar-feed event, the reschedule checks and the cancel email time are all computed one hour early. Istanbul has no DST, so most users are unaffected.
- Fix: refine once with the offset at the first result:
  ```ts
  function zonedTimeToUtc(d, t, tz) {
    const wall = Date.parse(`${d}T${t}:00Z`);
    const off = (at: number) => { const p = parts(new Date(at), tz); return Date.UTC(+p.year, +p.month-1, +p.day, p.hour==="24"?0:+p.hour, +p.minute, +p.second) - at; };
    let utc = wall - off(wall);
    utc = wall - off(utc);          // second pass uses the offset at the real instant
    return new Date(utc);
  }
  ```
  Put it in one shared module (`supabase/functions/_shared/time.ts`) instead of seven copies.

### EDGE-10: send-lesson-reminder re-sends to both people when only one email failed
- Severity / confidence: low / high
- Where: send-lesson-reminder/index.ts:199-242 (`allSent = false` → `update({ reminder_sent: false })`)
- Problem: success is tracked for the booking as a whole. If the student's email went out but the teacher's failed (Resend 4xx/5xx, or a teacher UUID with no profile or email), the claim is released. The next cron run, every 10 minutes over a 20-minute window (migration_66.sql:42), sends the student the same reminder again.
- Scenario: Resend rejects the teacher's address. The student gets 2-3 identical "Dersin yaklaşıyor" emails for one lesson.
- Fix: add `student_reminder_sent` and `teacher_reminder_sent` booleans, or a `reminder_recipients_sent text[]`. Claim and skip per recipient. Release the booking claim only for the recipient that failed.

### EDGE-11: Anyone can make the public status page say "degraded"; it also exposes daily booking volume
- Severity / confidence: low / high
- Where: system-status/index.ts:51-57 (counts all `client_errors` in the last hour). supabase/migration_76.sql `client_errors_insert_anyone` (rate limit only per identical `message`+`page_url`). status.html:128, 172-180 (threshold 20).
- Problem: anon can insert `client_errors` rows with varying messages, and system-status reports the raw count. `bookings_last_24h` is a documented choice, but it hands competitors a daily sales count.
- Scenario: a script POSTs 25 rows to `/rest/v1/client_errors` with the public key and random messages. status.html then shows "Son 1 saatte 25 hata kaydı - normalin üzerinde" and overall degraded until the hour passes.
- Fix: count distinct sources instead, for example `count(distinct coalesce(user_id::text, page_url))`, or only rows with `user_id is not null`. Or drop `errors_last_hour` from the public response and keep it in admin.html. Consider returning `bookings_ok: count > 0` instead of the number.

### EDGE-12: reschedule-booking's overlap pre-check assumes 50 minutes and refuses valid moves around 25-minute trials
- Severity / confidence: low / high
- Where: reschedule-booking/index.ts:41 (`LESSON_MINUTES = 50`), 289-301 (the selected columns have no `duration_minutes`; `start + lessonMs`)
- Problem: since migration_137 a trial can be 25 minutes. The real DB guard (schema.sql:194-205) uses each row's `duration_minutes`; the pre-check does not.
- Scenario: a teacher has a 25-minute trial at 10:00. A student tries to move their 50-minute lesson to 10:30, which is free from 10:25. The pre-check computes 10:00+50 > 10:30 and returns "Bu saat az önce doldu", even though the DB would accept it. The same happens when moving a 25-minute trial to 10:00 with a lesson at 10:30.
- Fix: select `duration_minutes` for `nearby`. Use `(b.duration_minutes || 50)` for each existing booking and `(booking.duration_minutes || 50)` for the one being moved.

## Checks with nothing found
- Trigger-secret checks: all 8 trigger/cron functions refuse an empty `TRIGGER_SECRET` and a missing or incorrect header before reading the body. The string comparison is not constant-time, but there is no practical remote timing attack. The secret was hard-coded in migrations 65-112 (public repo). migration_124 moved it to Vault (`armus_trigger_headers()`) and rewrote every function and cron job; migration_137 uses the helper. Ops note, not verifiable statically: confirm the Edge Functions' `TRIGGER_SECRET` was set to the new value (step c), otherwise the burnt old value from git still works.
- DB wrappers that hold the secret (`notify_policy`, `notify_teacher_no_show_refunds`) and the service-role RPCs called here (`claim_verification_send`, `mark_email_verified`, `reserve/resolve_login_attempt`, `refund_booking_to_credit`, `apply_booking_reschedule`, `close_deleted_student_lessons`, `cancel_deleted_teacher_lessons`) all `revoke all ... from public, anon, authenticated`. Users cannot call them directly through RPC.
- JWT functions validate the token with `auth.getUser()` themselves, so they are safe even if "Verify JWT" were off.
- IDOR in cancel-booking: the caller must be the booking's student, its teacher (`String(user.id) === booking.teacher_id`) or `profiles.is_admin`. `is_admin`, `role` and `email` are locked by `enforce_teacher_profile_lock` (migration_104). The claim is a conditional `status = 'confirmed'` update, so there is no double refund.
- IDOR in reschedule-booking: request, respond and withdraw all re-derive the role from the booking. Only the non-requester can respond and only the requester can withdraw. `apply_booking_reschedule` re-checks under `FOR UPDATE`: the lesson has not started, the new slot is not in the past, the request is still pending.
- IDOR in delete-account and verify/send-verification: they only act on `user.id` from the JWT.
- calendar-feed token: `calendar_token` is a random uuid. `profiles` SELECT is own-row or admin only (migration_67/70), and `masked_profiles` (migration_133) does not include it. A null token never matches. The response has `Cache-Control: no-store`.
- get-teacher-busy-times returns only `lesson_date`/`lesson_time` (no student, no price), is bounded (date cutoff + limit 5000), and returns no DB error text. Public access is documented and intended.
- site-chat history is rebuilt server-side from `site_chat_logs`, so forged assistant turns are not possible. `sessionId` is a client `crypto.randomUUID()` and logs are admin-only. The reply is rendered with `armusEscapeHtml` (i18n.js:2855).
- verify-email-code: 5 attempts per code (claimed atomically), 10-minute expiry, 45-second resend cooldown and 8 codes per 24 hours under an advisory lock (migration_78). About 40 guesses a day against 900,000 codes, so brute force is not practical. The cap is per user and `profiles.email` is locked, so the resend endpoint cannot be aimed at arbitrary addresses.
- HTML emails: every user-controlled value (profile names, `student_name`, `teacher_name`, review comment, message preview, contact name/email/message, teacher email in the ban suggestion) goes through `escapeHtml` and is only placed in text nodes. URLs in `href` contain only uuids or `encodeURIComponent` output.
- Email header injection: all mail goes through Resend's JSON API. send-contact-email strips CR/LF from name and email before subject/reply_to, and no other subject takes raw multi-line input.
- Input sizes and types: contact (200/200/5000), site-chat (2000 chars, sessionId 100), push name (80) and count (1-500), notify/policy id lists (uuid-filtered, capped at 500), reschedule date/time regexes. Non-uuid ids just produce a lookup miss (404/skip).
- CORS: the user-facing functions send `Access-Control-Allow-Origin: *`. Auth is a bearer header, not cookies, so this enables no CSRF. Trigger-only functions and calendar-feed send no CORS headers.
- Error leakage: every client-facing error is a fixed Turkish string. DB and GoTrue errors and stack traces only go to `console.error`. No secret is echoed. login-with-throttle returns only `access_token`/`refresh_token`.
- notify-lessons-cancelled and policy-notices only email about bookings that really are cancelled, or deleted/banned teachers that really are gone/banned, so a replay cannot announce a live lesson as cancelled.
- send-teacher-status-email sends based on the current `profiles.status`, not the body. send-review-reminder un-claims on failure. send-message-notification and the push function shorten teacher names for students as the policy requires.
- x-forwarded-for: the per-IP limits (contact, chat, sign-in log) trust the last entry and fail closed when the header is missing. Whether that entry is the real client IP on Supabase's gateway cannot be confirmed statically; worth one manual check.
