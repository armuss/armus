# ARMUS audit: chat, files and storage (prefix CHAT)

Scope: mesajlar.html, messages.js, conversations/messages/message_reactions/message_edit_history/message_reports/teacher_reports (live definitions checked against the latest migration that defines each object; 130/131 ignored), storage buckets `teacher-uploads` / `chat-attachments` (there is no separate avatar bucket: profile photos go to teacher-uploads), send-message-notification, the message_new branch of send-push-notification, mobile/app/chat/[id].tsx, mobile/lib/messages.ts, mobile/lib/chatMedia.ts, mobile/components/ChatAttachment.tsx / VoiceCard / AttachTray / MessageMenu / TeacherReportSheet, plus admin.html where it reads chat data. Static reading only. The only thing run was local node checks of the regexes and of `decodeURIComponent`.

## Findings

### CHAT-1: A client can set `messages.created_at` (and `read_at`, `edited_at`) on INSERT, which bypasses the 120/hour cap and the 15-minute edit window and lets a sender fake the timeline
- Severity / confidence: High / high
- Where: supabase/migration_132.sql:36-49 (`messages_not_deleted_on_insert` only resets `deleted_at`). supabase/migration_87.sql:28-39 (`messages_under_rate_limit` counts `m2.created_at > now() - interval '1 hour'`). supabase/migration_112.sql:731-744 (`messages_insert_own` places no limit on any column except sender/conversation). supabase/migration_132.sql:114 (edit window `old.created_at < now() - interval '15 minutes'`). No column-level GRANT/REVOKE on `messages` exists anywhere.
- Problem: on INSERT, `created_at`, `read_at`, `edited_at` and `corrected_of_id` are taken straight from the client. Three rules depend on `created_at` being honest: the anti-flood cap (migration_69/87), the edit window (migration_132), and message ordering, which the threads, `conversation_previews` and the admin dispute view all use.
- Scenario:
  1. Email flood. Any student account first creates a conversation with any approved teacher (`?teacher=<id>`, no relationship needed). It then loops `insert into messages (conversation_id, sender_id, body, created_at) values (..., 'merhaba', '2000-01-01')`. Backdated rows never count toward `messages_under_rate_limit`, so the loop is unlimited. Each insert fires `notify_new_message`, which sends a Resend email and a push. The teacher's inbox gets flooded and ARMUS's shared Resend quota runs out, which also stops verification codes, lesson reminders and payment emails for everyone. This is exactly what migration_69 set out to prevent.
  2. Edit window bypass. The sender inserts with `created_at = '2099-01-01'`. `old.created_at < now() - 15 min` is never true, so they can rewrite the message at any time, for example after a dispute is opened. The message is also pinned as the last message and keeps the conversation at the top of the other person's list.
  3. Forged timeline. A teacher inserts a message with `created_at` set to before the student's earlier reply, for example "Nakit öde, indirim yaparım". In both clients and in admin.html's `openConversationDetail` (ordered by created_at) it appears to come before the student's answer, which fabricates the context of a dispute.
  4. `read_at = now()` on insert means the recipient never gets an unread badge for that message. `edited_at` on insert shows a fake "(düzenlendi)".
- Fix: force these columns server-side in the existing BEFORE INSERT trigger.
  ```sql
  create or replace function public.messages_not_deleted_on_insert()
  returns trigger language plpgsql as $$
  begin
    new.deleted_at      := null;
    new.created_at      := now();
    new.read_at         := null;
    new.edited_at       := null;
    new.corrected_of_id := null;   -- vestigial feature, no UI writes it
    return new;
  end; $$;
  ```
  RLS WITH CHECK runs after BEFORE triggers, and the rate-limit function only counts rows that already exist, so nothing else changes. Then look for rows that were already abused: `select id, sender_id, created_at from messages where created_at > now() + interval '1 minute' or created_at < (select c.created_at from conversations c where c.id = conversation_id);`

### CHAT-2: An approved teacher can silently replace the admin-reviewed photo, intro video or certificate at the same public URL (teacher-uploads owner UPDATE/DELETE)
- Severity / confidence: Medium / high
- Where: supabase/migration_52.sql:26-36 (`teacher_uploads_update_authenticated` / `_delete_authenticated`: `auth.uid() = owner`), mirrored in schema.sql:3096-3105. The lock this gets around is supabase/migration_104.sql:141-159 (`application_locked`: an approved teacher cannot change `photo_url`, `video_url` or `certificate_file_url`). Clients: apply-teacher.html:1312, settings.html:1017, mobile/lib/profile.ts:68 (`upsert: true`).
- Problem: the database deliberately freezes an approved teacher's photo, video and certificate URLs. The photo has to pass the white-background rule and admin review. But the teacher stays the storage `owner` of those objects, and the owner may overwrite them. `storage.from('teacher-uploads').update('<uid>/photo-<ts>.jpg', newJpeg)` or `upload(..., {upsert:true})` changes the bytes behind the unchanged, locked URL, so the profile trigger never fires.
- Scenario: after approval, a teacher overwrites `<uid>/photo-<ts>.jpg` with a JPEG that says "WhatsApp 0532 123 45 67", or overwrites the intro video with one that shows the number. Every visitor to teacher.html, the marketplace cards and the app now sees off-platform contact details. That gets around the whole contact-sharing policy and the photo moderation, with no admin review and no trace in `profiles`. The teacher could also overwrite or delete the certificate file the admin approved. The MIME allowlist (jpeg/png/pdf/video) does not stop any of this.
- Fix: nothing legitimate overwrites or deletes these objects, since every upload goes to a fresh timestamped path. delete-account uses the service role, which bypasses RLS. Make the objects immutable for users:
  ```sql
  drop policy if exists "teacher_uploads_update_authenticated" on storage.objects;
  drop policy if exists "teacher_uploads_delete_authenticated" on storage.objects;
  create policy "teacher_uploads_update_admin" on storage.objects for update to authenticated
    using (bucket_id = 'teacher-uploads' and public.is_admin())
    with check (bucket_id = 'teacher-uploads' and public.is_admin());
  create policy "teacher_uploads_delete_admin" on storage.objects for delete to authenticated
    using (bucket_id = 'teacher-uploads' and public.is_admin());
  ```
  Also change `upsert: true` to `upsert: false` at the three client call sites listed above.

### CHAT-3: A sender can swap or erase a chat attachment after sending it (chat-attachments owner UPDATE/DELETE), which gets around the edit window, the edit history and report evidence
- Severity / confidence: Medium / high
- Where: supabase/migration_52.sql:41-50 (`chat_attachments_update_authenticated` / `_delete_authenticated`: `auth.uid() = owner`), schema.sql:3261-3270.
- Problem: a message's `attachment_url` is protected by the 15-minute window and `message_edit_history`. The bytes behind that URL are not: the uploader can overwrite or remove them at any time. When a message is deleted, `message_edit_history` keeps only the URL ("so a complaint can still be looked into", migration_132), so the evidence disappears once the object is deleted.
- Scenario: a teacher sends a harassing photo or voice note. The student reports it (message_reports). The teacher then calls `storage.from('chat-attachments').remove(['<conv>/<uid>-<ts>.jpg'])`, or overwrites the object with a harmless image. The admin opening the report sees a broken image or a different picture, and there is no "(düzenlendi)" and no history row. The same trick can silently change a PDF worksheet or price list long after the 15-minute window.
- Fix: same as CHAT-2. The comment in migration_52 already says the app never calls `remove()`, and uploads always use fresh paths.
  ```sql
  drop policy if exists "chat_attachments_update_authenticated" on storage.objects;
  drop policy if exists "chat_attachments_delete_authenticated" on storage.objects;
  create policy "chat_attachments_delete_admin" on storage.objects for delete to authenticated
    using (bucket_id = 'chat-attachments' and public.is_admin());
  ```
  No update policy at all.

### CHAT-4: Either participant can rewrite `edited_at`, `read_at` and `reply_to_id`, so a sender can hide an edit from the admin
- Severity / confidence: Medium / high
- Where: supabase/migration_132.sql:56-126 (`enforce_message_edit_rules`): when body and attachment are unchanged there is no check at all, and `edited_at` is only forced on a content edit (line 121). supabase/migration_139.sql:30 lets anyone set `reply_to_id` to null. The `messages_update_participant` policy (migration_6) is open to both participants. admin.html:3851 fetches `message_edit_history` only for `messages.filter(m => m.edited_at || m.deleted_at)`.
- Problem: after the sender edits a message (a history row is written and `edited_at` is set), anyone in the conversation can run `update messages set edited_at = null`, or set it to any value on any message. `read_at` can be set or cleared by either side, including the sender on their own message. `reply_to_id` can be nulled by the other party.
- Scenario: a teacher sends "Dersi iptal edersen paranı geri vermem", edits it within 15 minutes to "Tamam", then runs `update messages set edited_at = null where id = …`. The student sees no "(düzenlendi)". The admin investigating in admin.html never loads that message's history, because `edited_at` is null, so the original text is effectively invisible even though the row exists. The reverse also works: a recipient can set `edited_at` on the other person's message so it falsely shows as edited. A sender can set `read_at` on their own new messages to suppress the recipient's unread badge.
- Fix: inside `enforce_message_edit_rules`, before the "already deleted" branch:
  ```sql
  if new.reply_to_id is distinct from old.reply_to_id
     and (new.reply_to_id is not null or exists (select 1 from messages x where x.id = old.reply_to_id)) then
    raise exception 'message_locked: reply_to_id cannot be changed';
  end if;
  if new.read_at is distinct from old.read_at then
    if auth.uid() is not null and (auth.uid() = old.sender_id or old.read_at is not null or new.read_at is null) then
      raise exception 'read_locked: only the recipient can mark a message read, once';
    end if;
    new.read_at := now();
  end if;
  ```
  The `exists` test still lets the FK's ON DELETE SET NULL through, because the referenced row is already gone by then. In the editing branch, add `else new.edited_at := old.edited_at;` so `edited_at` only ever changes on a real content edit. In admin.html:3851, fetch history for every message id in the conversation, not only the ones with `edited_at` or `deleted_at`.

### CHAT-5: The contact-sharing block is easy to get around, including through a PDF's file name in the normal UI
- Severity / confidence: Medium / high
- Where: supabase/migration_124.sql:150-204 (live `enforce_no_contact_sharing`: it only regex-checks `new.body`; for `attachment_url` it checks only the prefix, lines 170-177). messages.js:336-349 and 366-367; mobile/lib/chatMedia.ts:104-116 and 161 (the PDF name is kept in the path and shown in the bubble); mesajlar.html:1840 and mobile/components/ChatAttachment.tsx:74 (the name is displayed).
- Problem / scenario (bypasses I verified):
  1. PDF file name, normal UI, no skill needed. Before any booking, a student or teacher attaches a PDF named "WhatsApp 0532 123 45 67.pdf". `armusSafeFileName` / `safeName` keep letters, digits and `-`, and the bubble on both web and app shows "WhatsApp-0532-123-45-67.pdf". The body is empty, so neither the client check nor the trigger looks at it.
  2. Direct API attachment URL. The trigger only requires the `.../chat-attachments/<this conversation>/` prefix and no `..`. The object does not even have to exist. `attachment_url = <prefix>x--Bana%20WhatsApp%20yaz%3A%200532%20123%2045%2067.pdf` with `attachment_type='file'` shows arbitrary percent-decoded text as the file name.
  3. Body regex: `(\d[ \-.()]{0,2}){7,}\d` accepts only spaces, `-`, `.` and `()` as separators, and at most 2 of them. These all pass: "0532/123/45/67", "0532,123,45,67", "0532   123   45   67", digits separated by newlines (the client regex uses `\s` and blocks these, but the server allows them), or the number split over two messages of 7 digits or fewer. Fullwidth digits "０５３２ １２３ ４５ ６７" also pass, because `\d` with libc/C collation is ASCII-only. So does spelling the number out in words.
  4. Email/keywords: "ali.veli @ yandex . com", a fullwidth "＠", "İnstagram"/"İNSTAGRAM" (Turkish capital İ is not a case variant of `i` under `~*`), zero-width characters ("what​sapp"), homoglyphs (Cyrillic "а"), and unlisted services (watsap, discord, skype, facebook, tiktok, yandex, icloud).
  5. Photos, videos and voice notes are not inspected at all. That is inherent, but it is the easiest channel.

  Reply quotes and edits are checked. Quotes only re-display text that already passed the trigger, and the trigger fires on `update of body, attachment_url`.
- Fix:
  (a) In the trigger, require the full URL to match the shape the apps produce: `'^' || prefix || auth.uid()::text || '-\d{13}(--[A-Za-z0-9_-]{1,60})?\.(jpg|jpeg|png|gif|webp|mp4|mov|webm|m4a|mp3|ogg|pdf)$'`. Also require that the object exists: `exists (select 1 from storage.objects o where o.bucket_id='chat-attachments' and o.name = substr(new.attachment_url, length(prefix_without_conv)+1) and o.owner = auth.uid())`. The owner can already select it, so this works in the invoker-rights trigger. Then run the contact regexes on `replace(<file-name part>, '-', ' ')` as well as on the body.
  (b) Normalise the body before matching: `v := lower(normalize(new.body, NFKC))`, strip `[​-‍⁠﻿]`, map `i̇`/`İ` to `i`. Widen the separator class to `[^0-9a-z]{0,3}`. Add common variants (watsap, vatsap, discord, skype, facebook, yandex, icloud, mail adresim).
  Keep messages.js:392-404 and mobile/lib/messages.ts:355-366 in sync. Weigh (b) against CHAT-6.

### CHAT-6: The contact-sharing block wrongly blocks ordinary pre-booking messages (dates, times, ranges, common words)
- Severity / confidence: Medium (functional) / high
- Where: supabase/migration_124.sql:192-194; the same regex is in messages.js:394-401 and mobile/lib/messages.ts:356-363.
- Problem: any 8 digits with `.`, `-` or a space between them counts as a phone number, and the keyword list has substring stems and English words. Run locally against the same patterns, every one of these is BLOCKED as "contact sharing": "15.12.2026 tarihinde müsait misiniz?", "Salı 14.00-15.00 arası uygun", "2025-2026 dönemi için YDS hazırlık", "Bütçem 1000-1500 TL", "Can we practise signal words for present perfect?", "What is your outlook on IELTS writing?", "imo the speaking part is harder", "Kitabın sayfa numarası 45", "E-postamı kontrol ettim", "Telefonum bozuldu, bilgisayardan giriyorum".
- Scenario: a prospective student messages a teacher before booking to agree a first-lesson time ("14.00-15.00", "15.12.2026"), or asks about English grammar terms. The message is refused with the "iletişim bilgisi paylaşımı yasak" warning. This happens exactly in the pre-booking conversations that are supposed to lead to a booking, on an English-teaching site where "signal", "outlook" and "imo" are everyday words.
- Fix: before the digit test, drop date, time and year-range tokens: `\m\d{1,2}[./]\d{1,2}[./](19|20)\d{2}\M`, `\m([01]?\d|2[0-3])[.:][0-5]\d\M`, `\m(19|20)\d{2}\s*[-–]\s*(19|20)\d{2}\M`. Raise the phone threshold to 10 or more digits (Turkish mobile numbers have 10 or 11). Make the Turkish stems whole words with suffixes (`\mnumara(m|mı|mdan|mız)\M`, `\mtelefon(um|umu|umdan) ?(numara|no)`). Remove `signal`, `outlook` and `imo` as bare words, or require app context ("signal'den", "signal app"). Apply the same change to the two client copies.

### CHAT-7: Chat threads load only the oldest 1000 messages (web and app), so newer messages vanish on reload
- Severity / confidence: Medium (functional) / high
- Where: messages.js:124-134 (`armusGetMessages`: `.order("created_at", { ascending: true })`, no range); mobile/lib/messages.ts:215-224 (`getMessages`, same). The 1000-row PostgREST cap is acknowledged in mobile/lib/messages.ts:130-135 and admin.html:3846-3849.
- Problem: PostgREST returns at most 1000 rows, and with ascending order those are the 1000 oldest.
- Scenario: a long-running student–teacher pair (weekly lessons, homework PDFs, voice notes) passes 1000 messages. From then on, opening the chat on the website or the app shows the history up to message 1000 and stops. Anything newer only appears live while the screen is open and is gone again after a reload or app resume (`[id].tsx` reloads on AppState 'active'). Reply quotes to the hidden messages show "Bu mesaj artık yok". The conversation list preview (from `conversation_previews`) shows a last message that the thread does not contain.
- Fix: load the newest page and reverse it on the client: `.order('created_at', {ascending:false}).order('id', {ascending:false}).limit(200)`. Add "load older" with `.lt('created_at', oldestLoaded)`. Fetch a quoted message by id when it is not loaded. Do this in both messages.js and mobile/lib/messages.ts. `armusGetReactions` / `getReactions` should also be limited to the loaded message ids.

### CHAT-8: A participant can make a conversation crash the other person's mobile app (malformed `%` escape in a PDF attachment URL)
- Severity / confidence: Medium / high that the call throws; medium on the exact crash behaviour in release builds
- Where: mobile/lib/chatMedia.ts:112-116 (`decodeURIComponent(...)` with no try/catch), called during render at mobile/components/ChatAttachment.tsx:67 and :74. There is no `ErrorBoundary` anywhere under mobile/app. The web version, messages.js:344-349, does wrap it in try/catch.
- Problem: the DB accepts any `attachment_url` that starts with this conversation's chat-attachments prefix and contains no whitespace, quotes or `..` (migration_124.sql:170-177 and the column CHECK). `%` is allowed and the file does not have to exist.
- Scenario: a student (or teacher) inserts `{attachment_type:'file', attachment_url:'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/chat-attachments/<conv>/x--%E0%A4%A.pdf'}`. I checked locally that `decodeURIComponent` throws `URIError: URI malformed` on it. Every time the other person opens that chat in the app, including by tapping the push notification, the FlatList render throws with no error boundary. The app crashes or blanks, and the victim cannot read the conversation in the app until the sender deletes the message, which only the sender can do.
- Fix: wrap the decode the way the website does: `let last = ''; try { last = decodeURIComponent(...) } catch { last = '' }`. Also add a root `ErrorBoundary` export in mobile/app/_layout.tsx. The strict URL pattern from CHAT-5(a) closes this at the database too.

### CHAT-9: Teachers' certificate files in the public teacher-uploads bucket have guessable names
- Severity / confidence: Medium / medium
- Where: apply-teacher.html:1301-1316 (`path = ${session.id}/${folder}-${Date.now()}.${ext}`), with uploads made as each file is picked: photo at :1487, certificate at :1508, video at :1574. The bucket is public (schema.sql:3061-3069). masked_profiles (migration_133.sql:31-32) gives `photo_url` and `video_url` of every approved teacher to anon.
- Problem: `certificate_file_url` is deliberately never exposed (it is not in masked_profiles). The certificate typically shows the teacher's full legal name, which ARMUS hides from students to prevent off-platform contact. But its object name is `<public teacher uuid>/certificate-<ms timestamp>.<ext>`, and the public photo and video URLs from the same application session give the timestamps on either side of it.
- Scenario: an anonymous visitor reads a teacher's `photo_url` (…/photo-1733500000000.jpg) and `video_url` (…/video-1733500095000.mp4). They then request `…/object/public/teacher-uploads/<uid>/certificate-<t>.{pdf,jpg,jpeg,png}` for every `t` between the two. That is about 95,000 × 4 unauthenticated GETs, a matter of minutes. The hit downloads the certificate, with the full name and possibly other ID details.
- Fix: use unguessable names for everything that is not meant to be public, e.g. `${session.id}/certificate-${crypto.randomUUID()}.${ext}`. Better, put certificates in a private bucket and give admins signed URLs. Copy existing certificates to random names (service role) and update `profiles.certificate_file_url`.

### CHAT-10: The messaging helper functions can be called as RPC by anyone, which leaks block and booking relationships
- Severity / confidence: Low / high
- Where: supabase/migration_101.sql:32-46 (`is_pair_blocked`, whose comment says it is "never exposed as its own RPC, since it would let anyone probe whether some OTHER student is blocked"); supabase/migration_90.sql:59-77 (`teacher_may_contact_student`). Both are SECURITY DEFINER in `public` with no REVOKE, so the default Supabase grants make them executable by anon and authenticated.
- Problem / scenario: `rpc('is_pair_blocked', {p_teacher_id, p_student_id})` tells anyone whether that teacher blocked that student. `rpc('teacher_may_contact_student', {target_student_id, acting_teacher_id})` tells whether a student has ever booked a given teacher. A teacher knows their own students' ids and can read every teacher id from masked_profiles, so they can list which other teachers a student uses (poaching) and whether other teachers have blocked that student. Student ids also leak to any client through CHAT-11.
- Fix: these functions sit inside RLS policies, so the caller still needs EXECUTE and the grant cannot simply be revoked. Make them answer only for the caller instead: add `and (auth.uid() in (p_teacher_id, p_student_id) or public.is_admin())` to `is_pair_blocked`, and `and (acting_teacher_id = auth.uid() or public.is_admin())` to `teacher_may_contact_student`. Every policy that calls them already requires `auth.uid()` to be one of those parties.

### CHAT-11: Reaction-removal events (and admin message removals) from every conversation are broadcast to every Realtime subscriber
- Severity / confidence: Low / medium
- Where: message_reactions and messages are in `supabase_realtime` (migration_139.sql:146-155, migration_6.sql:69). The clients subscribe to unfiltered DELETE: messages.js:467 and 489-495, mobile/lib/messages.ts:317-320 and 399.
- Problem: Supabase Realtime does not apply RLS to DELETE events and cannot filter them. With RLS on, the old record carries the primary key, which for message_reactions is `(message_id, user_id)`.
- Scenario: any client with the anon key opens `postgres_changes` DELETE on `message_reactions` and collects the user ids (students included) and message ids of everyone who removes a reaction anywhere on the platform. Those ids feed CHAT-10. Separately, every open chat on web and app refetches all its reactions whenever anyone anywhere removes one, which is load that grows with users × events.
- Fix: soft-delete reactions (make `emoji` nullable or add `removed_at`, and have the client update instead of delete). Then the event is an RLS-checked UPDATE that can be filtered by `conversation_id`, and the DELETE listeners can go. Optionally do the same for admin message removal.

### CHAT-12: The chat-attachments upload policy accepts any authenticated user writing any path
- Severity / confidence: Low / high
- Where: supabase/migration_18.sql:39-42 (`with check (bucket_id = 'chat-attachments')`), never narrowed (schema.sql:3249-3252). Compare teacher-uploads, which was fixed in migration_74.
- Problem / scenario: a brand-new account can upload unlimited 25 MB PDFs, videos and images to any key, including other conversations' folders and keys outside any conversation. Each one gets a public URL on the project's storage domain. That is free hosting for phishing PDFs or videos tied to ARMUS, plus storage and bandwidth cost.
- Fix:
  ```sql
  drop policy if exists "chat_attachments_insert_authenticated" on storage.objects;
  create policy "chat_attachments_insert_authenticated" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'chat-attachments'
    and array_length(storage.foldername(name), 1) = 1
    and public.is_chat_attachment_participant(name)
    and split_part(name, '/', 2) like auth.uid()::text || '-%'
  );
  ```
  This matches the paths built at messages.js:367 and chatMedia.ts:48 and :166.

### CHAT-13: `teacher_reports` eligibility can be met with an empty conversation the reporter creates himself
- Severity / confidence: Low / high
- Where: supabase/migration_112.sql:674-696 (the `booking_id is null and exists (conversation ...)` branch). The live `conversations_insert_participant` (migration_101.sql) lets any student open a conversation with any approved teacher and does not check `is_banned` or `account_locked`.
- Problem / scenario: the policy says reports come "only [from] someone who actually had a lesson or a conversation with them". But a student can create that conversation in the same second (`mesajlar.html?teacher=<id>`), without sending any message. Any account, including banned or locked ones and throwaway sign-ups, can file a teacher_report against every approved teacher, so the admin queue fills with unsubstantiated reports.
- Fix: in the conversation branch, require that the teacher actually wrote something: `exists (select 1 from messages m join conversations c on c.id = m.conversation_id where c.student_id = auth.uid() and c.teacher_id = teacher_reports.teacher_id and m.sender_id = teacher_reports.teacher_id)`. Also require that the reporter is not banned or locked. Optionally add the same banned/locked check to `conversations_insert_participant`.

### CHAT-14: `message_reports` insert accepts any status and resolver fields and a note of any length
- Severity / confidence: Low / high
- Where: supabase/migration_102.sql:26-30 (`note text` with no length limit) and :44-58 (the insert policy does not constrain `status`, `resolved_at` or `resolved_by`). Unlike `teacher_reports` (migration_112.sql:676-680).
- Scenario: a reporter can insert `status='resolved', resolved_by=<an admin's id>`, which puts a forged "closed by admin X" entry in the moderation record. They can also attach a multi-megabyte `note` to a report on each of the other party's messages. admin.html:6811-6813 loads every report with `select *` on every admin page load, so the admin panel slows down.
- Fix:
  ```sql
  alter table message_reports add constraint message_reports_note_len check (note is null or char_length(note) <= 2000) not valid;
  ```
  Then recreate `message_reports_insert_own` with `and status = 'open' and resolved_at is null and resolved_by is null` added.

### CHAT-15: The admin report list shows deleted reported messages as "(sadece ek dosya)" and never shows what they said
- Severity / confidence: Low (functional) / high
- Where: admin.html:6811-6813 selects `message:messages(body, attachment_type, created_at)` without `deleted_at`. admin.html:5596-5599 then tests `r.message.deleted_at`, which is always undefined, and `deleted_original` is never filled on this path. Only `armusAdminGetAllMessageReports` (messages.js:273-290) does that, and admin.html does not use it.
- Scenario: a harasser deletes a message right after it is reported. The body is now `''`, so the admin's report table shows "(sadece ek dosya)" (attachment only) instead of "gönderen sildi: <original text>". The admin has to open Detaylar to find the original.
- Fix: add `deleted_at` to that select and merge in `armusAdminGetDeletedOriginals` the way messages.js:284-288 does, or call `armusAdminGetAllMessageReports` directly.

### CHAT-16: On the website, reopening the conversation that is already open can leave it with no live updates
- Severity / confidence: Low (functional) / medium
- Where: mesajlar.html:1353 (clicking a list item always calls `openConversation`) and :1487-1488 (`removeChannel(currentChannel)` is not awaited, then `armusSubscribeToMessages` runs). messages.js:474 uses a fixed topic, `.channel(\`messages-${conversationId}\`)`.
- Problem: realtime-js `channel(topic)` returns the existing channel when one with that topic is still in its list. The old one is still leaving, because `removeChannel` awaits the leave before teardown. `.subscribe()` on that leaving channel does not re-join (realtime-js 2.115: it only joins when `isClosed()`). The website loads 2.112.3; I am assuming it behaves the same. The app already works around this with `uniqueTopic` (mobile/lib/messages.ts:75-85); the website's reactions channel does too (messages.js:464), but its messages channel does not.
- Scenario: a user clicks the conversation that is already open (or A, then B, then A quickly). The channel finishes leaving, and new messages and edits stop appearing until a full reload.
- Fix: in messages.js:474 use a unique topic, `messages-${conversationId}-${Date.now().toString(36)}`. Optionally skip `openConversation` when `conversationId === activeConversationId`.

### CHAT-17: The new-message email preview for a PDF says "Mesaj"
- Severity / confidence: Low (cosmetic) / high
- Where: supabase/functions/send-message-notification/index.ts:58-63 (`attachmentPreviewLabel` has no `'file'` case; migration_138 added it).
- Fix: add `if (type === "file") return "📄 Belge";`.

## Checks with nothing found
- teacher-uploads INSERT is limited to the caller's own `<uid>/` folder (migration_74). SELECT/list is owner or admin only (migration_68). Overwrite and delete are a problem only as described in CHAT-2.
- chat-attachments SELECT/list is limited to owner, conversation participant (`is_chat_attachment_participant`) or admin (migration_68), so other conversations' folders cannot be listed.
- Both buckets have MIME allowlists and 25 MB limits (migration_49/138). No HTML or SVG is allowed, so stored-XSS hosting is blocked. The client limits (8/25/10 MB) are UI-only, which does no harm.
- Public read of chat files depends on unguessable UUID conversation ids. This is a documented trade-off, and the URL is not exposed anywhere else: email and push show only labels, and `message_edit_history` is admin-only.
- Sending into a conversation you are not part of: `messages_insert_own` requires `sender_id = auth.uid()`, participant, not banned, not locked, not blocked.
- Creating conversations: a student can only open one with an approved, non-banned teacher. A teacher needs a prior booking with that student. Roles are locked (`role_lock`, migration_104). Blocked pairs are refused (migration_101).
- A blocked student cannot send messages, create a new conversation, or add or change reactions. All of these check `is_pair_blocked`.
- A reply pointing at another conversation's message is refused by `enforce_message_reply` (same conversation required). `reply_to_id` cannot be re-pointed after sending (only nulled, see CHAT-4).
- A reaction on another conversation's message is refused: `message_reactions_fill` derives `conversation_id` from the message before RLS WITH CHECK runs. The emoji is restricted to a fixed set by CHECK.
- Reading another conversation's reactions or messages: SELECT policies require a participant (or admin). Realtime INSERT/UPDATE events are RLS-filtered. Only the PK-only DELETE events leak (CHAT-11).
- Contact sharing on edits: the trigger fires on `update of body, attachment_url`, and `message_reactions` cannot carry text. Reply quotes only re-display text that was already checked.
- The 15-minute edit window and sender-only edit and delete hold for UPDATE (`enforce_message_edit_rules`, `delete_message` checks `sender_id`). A deleted message cannot be edited, undeleted, or have its `edited_at` changed. A new message cannot be born deleted. The window can be bypassed only through CHAT-1.
- message_edit_history: admin-only SELECT; no INSERT/UPDATE/DELETE policies; not in the realtime publication. Realtime UPDATE events for a deleted message carry the cleared row, and the old record is PK-only.
- Deleted text never reaches non-admins through `conversation_previews`, reply quotes (shown as "Bu mesaj silindi" on web and app), or `message_reports`.
- message_reports: you can only report a message from the other party in a conversation you are part of; one report per message per reporter. Only the reporter and admins can read a report, and the reported user sees nothing. Updates are admin-only.
- teacher_reports: one open report per reporter per teacher. Status and resolver fields are pinned on insert. Only the reporter and admins can read them.
- Rendering: message bodies, file names, quotes, emoji and report notes are HTML-escaped (`escapeHtml`, `armusEscapeHtml`). Attachment URLs go through `armusSafeUrl` on the web, and the app only accepts `https://`.
- send-message-notification and send-push-notification: protected by the trigger secret. They notify only the other participant, show a teacher's name shortened, escape HTML, and preview at most 200/120 characters of text that has already been filtered.
- `conversation_previews` is security invoker with an explicit participant WHERE. Unread counts ignore deleted messages. Marking messages read touches only the other party's unread messages in your own conversation.
- Web and app ignore realtime events after switching conversations (`activeConversationId` guards, unique app topics).
