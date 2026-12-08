-- === the public views are read-only (RLS-1, critical) ======================
-- masked_profiles is a plain one-table view, so Postgres lets it be
-- written through - and a view runs with its owner's rights, which skips
-- the profiles table's row-level security. Only SELECT was ever granted
-- on purpose, but Supabase gives anon and authenticated everything on new
-- public objects by default: anyone could have deleted every approved
-- teacher (DELETE /rest/v1/masked_profiles?status=eq.approved) or
-- changed their status, availability and time zone.
revoke insert, update, delete, truncate, references, trigger on public.masked_profiles from public, anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.masked_reviews from public, anon, authenticated;

-- profiles are made by handle_new_user at sign-up and removed with the
-- account (delete-account) - never inserted or deleted by a client.
-- (profiles_insert_own let an account without a profile row insert one
-- with any is_admin / is_owner / status.)
drop policy if exists "profiles_insert_own" on public.profiles;

create or replace function public.profiles_guard_insert_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') in ('anon', 'authenticated') and not public.is_admin() then
    raise exception 'profile_write_denied: profiles are created at sign-up and removed with the account';
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists profiles_guard_insert on public.profiles;
create trigger profiles_guard_insert
  before insert on public.profiles
  for each row execute procedure public.profiles_guard_insert_delete();
drop trigger if exists profiles_guard_delete on public.profiles;
create trigger profiles_guard_delete
  before delete on public.profiles
  for each row execute procedure public.profiles_guard_insert_delete();

-- === profile fields a client could misuse (AUTH-1/2/3, XSS-2, LOGIC-13) ====
-- - photo, intro video and certificate must be files in the user's own
--   folder of ARMUS's storage (not any https host: an approved teacher
--   could swap what an outside URL serves, and every visitor's IP went to
--   that host)
-- - an approved teacher's name is reviewed like the rest of the listing
--   (it went out unreviewed on cards, profiles and new bookings)
-- - languages / weekly_availability / pending_changes keep their shapes
--   (a string where a list belongs broke the marketplace for everyone)
-- - last_active_at can't be set into the future ("online" forever)
-- Checked only when the column changes, so old rows keep working.
create or replace function public.profiles_guard_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  media_prefix text := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/teacher-uploads/' || new.id::text || '/';
  is_client boolean := coalesce(auth.role(), '') in ('anon', 'authenticated') and not public.is_admin();
begin
  if new.last_active_at is not null and new.last_active_at > now() then
    new.last_active_at := now();
  end if;

  if not is_client then
    return new;
  end if;

  if (new.photo_url is distinct from old.photo_url and new.photo_url is not null and left(new.photo_url, length(media_prefix)) <> media_prefix)
     or (new.video_url is distinct from old.video_url and new.video_url is not null and left(new.video_url, length(media_prefix)) <> media_prefix)
     or (new.certificate_file_url is distinct from old.certificate_file_url and new.certificate_file_url is not null and left(new.certificate_file_url, length(media_prefix)) <> media_prefix) then
    raise exception 'media_url_invalid: photos, videos and certificates must be uploaded to ARMUS';
  end if;

  if old.role = 'teacher' and old.status = 'approved' and new.name is distinct from old.name then
    raise exception 'name_locked: an approved teacher''s name changes through ARMUS support';
  end if;

  if new.languages is distinct from old.languages and new.languages is not null and jsonb_typeof(new.languages::jsonb) <> 'array' then
    raise exception 'languages_invalid: languages must be a list';
  end if;
  if new.weekly_availability is distinct from old.weekly_availability and new.weekly_availability is not null and jsonb_typeof(new.weekly_availability::jsonb) <> 'array' then
    raise exception 'availability_invalid: weekly availability must be a list';
  end if;
  if new.pending_changes is distinct from old.pending_changes and new.pending_changes is not null then
    if jsonb_typeof(new.pending_changes::jsonb) <> 'object'
       or coalesce(jsonb_typeof(new.pending_changes::jsonb -> 'languages'), 'array') not in ('array', 'null')
       or coalesce(jsonb_typeof(new.pending_changes::jsonb -> 'weekly_availability'), 'array') not in ('array', 'null')
       or coalesce(jsonb_typeof(new.pending_changes::jsonb -> 'price'), 'number') not in ('number', 'null') then
      raise exception 'pending_changes_invalid: a pending change has the wrong shape';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists profiles_guard_fields on public.profiles;
create trigger profiles_guard_fields
  before update on public.profiles
  for each row execute procedure public.profiles_guard_fields();

-- === messages: the server sets the times (CHAT-1/4, RLS-4) =================
-- created_at / read_at / edited_at came from the client: a backdated
-- created_at slipped past the 120-an-hour limit (one email + push each),
-- a future one kept a message editable forever, and the sender could
-- clear edited_at so the admin never saw the edit history.
create or replace function public.messages_not_deleted_on_insert()
returns trigger
language plpgsql
as $$
begin
  new.deleted_at := null;
  if coalesce(auth.role(), '') in ('anon', 'authenticated') then
    new.created_at := now();
    new.read_at := null;
    new.edited_at := null;
    if not public.is_admin() then
      new.corrected_of_id := null;
    end if;
  end if;
  return new;
end;
$$;

-- === message edits: read_at, edited_at, reply_to_id (CHAT-4) ==============
-- migration_132.sql's rules, plus: the answered message never changes, only
-- the other person marks a message read (once, never in the future), and
-- edited_at only moves with a real edit.
create or replace function public.enforce_message_edit_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_is_admin boolean := coalesce((select p.is_admin from profiles p where p.id = auth.uid()), false);
  is_client boolean := coalesce(auth.role(), '') in ('anon', 'authenticated');
begin

  if new.sender_id is distinct from old.sender_id
    or new.conversation_id is distinct from old.conversation_id
    or new.created_at is distinct from old.created_at
    or new.corrected_of_id is distinct from old.corrected_of_id
    or new.reply_to_id is distinct from old.reply_to_id
  then
    raise exception 'message_locked: sender_id, conversation_id, created_at, corrected_of_id and reply_to_id cannot be changed after sending';
  end if;

  if is_client and not caller_is_admin and new.read_at is distinct from old.read_at then
    if auth.uid() = old.sender_id or old.read_at is not null then
      new.read_at := old.read_at;
    elsif new.read_at is not null then
      new.read_at := least(new.read_at, now());
    end if;
  end if;

  -- already deleted: only read_at may still change
  if old.deleted_at is not null then
    if new.deleted_at is distinct from old.deleted_at
      or new.body is distinct from old.body
      or new.attachment_url is distinct from old.attachment_url
      or new.attachment_type is distinct from old.attachment_type
      or new.edited_at is distinct from old.edited_at
    then
      raise exception 'message_deleted: a deleted message cannot be changed';
    end if;
    return new;
  end if;

  -- deleting
  if new.deleted_at is not null then
    if auth.uid() <> old.sender_id then
      raise exception 'message_delete_denied: only the sender can delete a message';
    end if;

    insert into message_edit_history (message_id, body, attachment_url, attachment_type, edited_at, kind)
    values (old.id, old.body, old.attachment_url, old.attachment_type, now(), 'delete');

    new.deleted_at := now();
    new.body := '';
    new.attachment_url := null;
    new.attachment_type := null;
    new.edited_at := old.edited_at;
    return new;
  end if;

  -- editing
  if new.body is distinct from old.body
    or new.attachment_url is distinct from old.attachment_url
    or new.attachment_type is distinct from old.attachment_type
  then

    if auth.uid() <> old.sender_id then
      raise exception 'message_edit_denied: only the sender can edit a message';
    end if;

    if not caller_is_admin and old.created_at < now() - interval '15 minutes' then
      raise exception 'message_edit_expired: messages can only be edited within 15 minutes of sending';
    end if;

    insert into message_edit_history (message_id, body, attachment_url, attachment_type, edited_at, kind)
    values (old.id, old.body, old.attachment_url, old.attachment_type, now(), 'edit');

    new.edited_at := now();
  elsif is_client and new.edited_at is distinct from old.edited_at then
    -- no edit, no new edited_at (and it can't be cleared)
    new.edited_at := old.edited_at;
  end if;

  return new;
end;
$$;

-- === the contact-sharing filter (CHAT-5/6) =================================
-- Before a booking, a phone number, an email address or an outside app is
-- refused. It was easy to get round (a PDF named "WhatsApp 0532 …", slashes
-- between digits, fullwidth digits, "İnstagram", zero-width spaces) and it
-- refused ordinary messages ("15.12.2026", "14.00-15.00", "1000-1500 TL",
-- "signal words", "outlook", "sayfa numarası", "e-postamı kontrol ettim").
-- Now the text is normalised first, a phone number is a Turkish mobile
-- number or any run of 10+ digits, and the app names are whole words; the
-- attachment's file name is checked too.
create or replace function public.armus_has_contact_info(p_text text)
returns boolean
language plpgsql
immutable
as $$
declare
  t text := coalesce(p_text, '');
  digits text;
begin
  if t = '' then
    return false;
  end if;
  -- zero-width characters out, fullwidth digits and Turkish i's folded,
  -- a URL's encoded spaces and pluses back to what they were
  t := regexp_replace(t, '[​-‏⁠﻿­]', '', 'g');
  t := translate(t, '０１２３４５６７８９＠', '0123456789@');
  t := translate(t, 'İIı', 'iii');
  t := replace(replace(replace(t, '%20', ' '), '%2B', '+'), '%40', '@');
  t := lower(t);
  -- full dates (15.12.2026, 2026-12-15) aren't phone numbers - a date
  -- range written without spaces looked like a 16-digit number
  t := regexp_replace(t, '(^|[^0-9])[0-9]{1,2}[./-][0-9]{1,2}[./-](19|20)[0-9]{2}(?![0-9])', '\1 ', 'g');
  t := regexp_replace(t, '(^|[^0-9])(19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2}(?![0-9])', '\1 ', 'g');

  -- an email address, written out or spelled ("ali at gmail dot com")
  if t ~ '[a-z0-9._%+-]+\s*(@|\(at\)|\[at\])\s*[a-z0-9.-]+\s*\.\s*[a-z]{2,}'
     or t ~ '\m(gmail|hotmail|outlook|yahoo|yandex|icloud)\s*(\.|dot|nokta)\s*(com|net)\M' then
    return true;
  end if;

  -- a Turkish mobile number, with any separators
  if t ~ '(\+?\s*9\s*0[\s\-./,()]*)?0?[\s\-./,()]*5\d{2}[\s\-./,()]*\d{3}[\s\-./,()]*\d{2}[\s\-./,()]*\d{2}' then
    return true;
  end if;
  -- any other number of 10+ digits (separators allowed between them)
  digits := (regexp_match(t, '(\d[\s\-./,()]{0,2}){9,}\d'))[1];
  if digits is not null then
    return true;
  end if;

  -- outside apps, as whole words; "numaram/numaramı" and "telefonum" (my
  -- number / my phone), not "sayfa numarası"
  -- (the Turkish ı/İ were folded to i above)
  if t ~ '\m(whatsapp|whatsap|watsapp|wp|telegram|instagram|insta|snapchat|viber|skype|discord)\M'
     or t ~ '\m(numaram|numarami|numaramdan|numaramiz|telefonum|telefonumu|telefonumdan)\M' then
    return true;
  end if;

  return false;
end;
$$;

create or replace function public.enforce_no_contact_sharing()
returns trigger
language plpgsql
as $$
declare
  already_booked boolean;
  v_attachment_prefix text;
  v_file_name text;
begin

  -- an edit that leaves the text and the attachment as they were (or
  -- any other update that names those columns) is not checked again
  if tg_op = 'UPDATE'
     and new.body is not distinct from old.body
     and new.attachment_url is not distinct from old.attachment_url then
    return new;
  end if;

  -- an attachment is a file uploaded into this conversation's own folder
  -- of the chat-attachments bucket - never a link to somewhere else
  if new.attachment_url is not null then
    v_attachment_prefix := 'https://rwdxubadjbwdsmrmgmkr.supabase.co/storage/v1/object/public/chat-attachments/'
      || new.conversation_id::text || '/';
    if left(new.attachment_url, length(v_attachment_prefix)) <> v_attachment_prefix
       or position('..' in new.attachment_url) > 0 then
      raise exception 'attachment_url_invalid: an attachment must be a file uploaded to this conversation';
    end if;
    v_file_name := substr(new.attachment_url, length(v_attachment_prefix) + 1);
  end if;

  select exists (
    select 1
    from bookings b
    join conversations c on c.id = new.conversation_id
    where b.student_id = c.student_id
      and b.teacher_id = c.teacher_id::text
      and b.status = 'confirmed'
  ) into already_booked;

  if already_booked then
    return new;
  end if;

  if public.armus_has_contact_info(new.body) or public.armus_has_contact_info(v_file_name) then
    raise exception 'contact_sharing_blocked: iletisim bilgisi paylasimi ve platform disi iletisim, resmi bir ders satin alana kadar yasaktir';
  end if;

  return new;
end;
$$;

-- === storage: no swapping a file behind a reviewed or reported URL =========
-- (AUTH-1, CHAT-2/3/12) Every client writes a new timestamped path, so
-- nobody needs to overwrite; an approved teacher's reviewed photo, video
-- and certificate, and a sent (maybe reported) chat file, stay as they
-- were. Chat files go only into a conversation of the uploader, named
-- after them.
drop policy if exists "teacher_uploads_update_authenticated" on storage.objects;
drop policy if exists "teacher_uploads_delete_authenticated" on storage.objects;
create policy "teacher_uploads_delete_authenticated"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'teacher-uploads' and auth.uid() = owner
    and not exists (select 1 from public.profiles p where p.id = auth.uid() and p.status = 'approved')
  );

drop policy if exists "chat_attachments_update_authenticated" on storage.objects;
drop policy if exists "chat_attachments_delete_authenticated" on storage.objects;
drop policy if exists "chat_attachments_insert_authenticated" on storage.objects;
create policy "chat_attachments_insert_authenticated"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'chat-attachments'
    and exists (
      select 1 from public.conversations c
      where c.id::text = (storage.foldername(name))[1]
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
    )
    and left(storage.filename(name), 37) = auth.uid()::text || '-'
  );

-- delete-account lists what to remove while the owner still matches
-- (the storage schema isn't reachable through the API from the function)
create or replace function public.list_owned_storage_objects(p_owner uuid)
returns table (bucket_id text, name text)
language sql
stable
security definer
set search_path = public, storage
as $$
  select o.bucket_id, o.name from storage.objects o
  where o.owner = p_owner and o.bucket_id in ('teacher-uploads', 'chat-attachments');
$$;
revoke all on function public.list_owned_storage_objects(uuid) from public, anon, authenticated;

-- === reports and requests can't arrive pre-filled (RLS-6/9, CHAT-14, LOGIC-18)
-- A student's attendance report carried a "teacher explanation" the admin
-- read as the teacher's own words, and a backdated created_at; disputes,
-- withdrawal requests and message reports could arrive with admin notes,
-- a "processed by" admin or already resolved.
create or replace function public.reset_submitted_admin_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not (coalesce(auth.role(), '') in ('anon', 'authenticated') and not public.is_admin()) then
    return new;
  end if;
  if tg_table_name = 'attendance_reports' then
    new.teacher_explanation := null;
    new.explained_at := null;
    new.resolved_at := null;
    new.resolved_by := null;
    new.created_at := now();
    new.student_note := left(new.student_note, 2000);
  elsif tg_table_name = 'disputes' then
    new.admin_notes := null;
    new.resolved_at := null;
    new.created_at := now();
  elsif tg_table_name = 'withdrawal_requests' then
    new.admin_note := null;
    new.processed_at := null;
    new.processed_by := null;
    new.requested_at := now();
  elsif tg_table_name = 'message_reports' then
    new.status := 'open';
    new.resolved_at := null;
    new.resolved_by := null;
    new.created_at := now();
    new.note := left(new.note, 1000);
  end if;
  return new;
end;
$$;

drop trigger if exists attendance_reports_reset_admin_fields on public.attendance_reports;
create trigger attendance_reports_reset_admin_fields before insert on public.attendance_reports
  for each row execute procedure public.reset_submitted_admin_fields();
drop trigger if exists disputes_reset_admin_fields on public.disputes;
create trigger disputes_reset_admin_fields before insert on public.disputes
  for each row execute procedure public.reset_submitted_admin_fields();
drop trigger if exists withdrawal_requests_reset_admin_fields on public.withdrawal_requests;
create trigger withdrawal_requests_reset_admin_fields before insert on public.withdrawal_requests
  for each row execute procedure public.reset_submitted_admin_fields();
drop trigger if exists message_reports_reset_admin_fields on public.message_reports;
create trigger message_reports_reset_admin_fields before insert on public.message_reports
  for each row execute procedure public.reset_submitted_admin_fields();

-- the contact form goes through send-contact-email (its own limits);
-- anon could insert straight into the table and skip them (RLS-8)
drop policy if exists "contact_messages_insert_anyone" on public.contact_messages;

-- reporting a teacher "from a conversation" needs a real one - with a
-- message from that teacher, not an empty one the reporter opened (CHAT-13)
drop policy if exists "teacher_reports_insert_own" on public.teacher_reports;
create policy "teacher_reports_insert_own"
  on public.teacher_reports for insert
  with check (
    auth.uid() = reporter_id
    and status = 'open'
    and admin_note is null
    and resolved_at is null
    and resolved_by is null
    and (
      exists (
        select 1 from bookings b
        where b.student_id = auth.uid() and b.teacher_id = teacher_reports.teacher_id::text
          and (booking_id is null or b.id = booking_id)
      )
      or (
        booking_id is null
        and exists (
          select 1 from conversations c
          join messages m on m.conversation_id = c.id and m.sender_id = c.teacher_id
          where c.student_id = auth.uid() and c.teacher_id = teacher_reports.teacher_id
        )
      )
    )
  );

-- === blocks: no rewriting blocked_at (RLS-5, LOGIC-6) =======================
-- A teacher could backdate blocked_at to skip the cancel-cap recount on
-- unblock, or set it far ahead so the student's stuck credits never became
-- refundable. Blocks are added and removed, never edited; blocked_at is
-- the server's.
drop policy if exists "blocked_students_write_own" on public.blocked_students;
drop policy if exists "blocked_students_insert_own" on public.blocked_students;
drop policy if exists "blocked_students_delete_own" on public.blocked_students;
create policy "blocked_students_insert_own"
  on public.blocked_students for insert
  with check (auth.uid() = teacher_id);
create policy "blocked_students_delete_own"
  on public.blocked_students for delete
  using (auth.uid() = teacher_id);

create or replace function public.blocked_students_stamp()
returns trigger
language plpgsql
as $$
begin
  new.blocked_at := now();
  return new;
end;
$$;
drop trigger if exists blocked_students_stamp on public.blocked_students;
create trigger blocked_students_stamp
  before insert on public.blocked_students
  for each row execute procedure public.blocked_students_stamp();

-- === reviews only after the lesson really happened (LOGIC-1, AUTH-12) ======
-- The check was the lesson's date only: a lesson later today counted as
-- past, and a review stayed after its lesson was cancelled - one credit,
-- booked and cancelled again and again, wrote any number of reviews about
-- any teacher. Now the lesson must have ended, still be confirmed, have no
-- no-show report against the teacher, and the student mustn't be banned or
-- locked.
drop policy if exists "reviews_insert_own_student" on public.reviews;
create policy "reviews_insert_own_student"
  on public.reviews for insert
  with check (
    auth.uid() = student_id
    and student_name = (select p.name from profiles p where p.id = auth.uid())
    and not exists (
      select 1 from profiles p
      where p.id = auth.uid() and (coalesce(p.is_banned, false) or coalesce(p.account_locked, false))
    )
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.teacher_id = reviews.teacher_id
        and b.status = 'confirmed'
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes) <= now()
        and not exists (
          select 1 from attendance_reports r
          where r.booking_id = b.id and r.type = 'no_show' and r.status <> 'dismissed'
        )
    )
  );

-- reviews on lessons cancelled afterwards (without the late fee) go
create or replace function public.drop_reviews_of_cancelled_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from reviews where booking_id = new.id;
  return new;
end;
$$;
drop trigger if exists bookings_drop_reviews_on_cancel on public.bookings;
create trigger bookings_drop_reviews_on_cancel
  after update of status on public.bookings
  for each row
  when (old.status is distinct from 'cancelled' and new.status = 'cancelled' and not new.late_cancel)
  execute procedure public.drop_reviews_of_cancelled_booking();

-- a banned or locked student files no attendance reports (AUTH-12):
-- migration_140.sql's policy plus that check
drop policy if exists "attendance_reports_insert_own_student" on public.attendance_reports;
create policy "attendance_reports_insert_own_student"
  on public.attendance_reports for insert
  with check (
    auth.uid() = student_id
    and status = 'open'
    and not false_report
    and not exists (
      select 1 from profiles p
      where p.id = auth.uid() and (coalesce(p.is_banned, false) or coalesce(p.account_locked, false))
    )
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.status = 'confirmed'
        and b.teacher_id = attendance_reports.teacher_id
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            <= now() - (case when attendance_reports.type = 'no_show' then make_interval(mins => b.duration_minutes / 5) else interval '0' end)
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes) + interval '24 hours' >= now()
    )
  );

-- === helpers that answered for anyone (RPC-4, LOGIC-7, CHAT-10) ============
-- "has student S booked teacher T", "has T blocked S" - for any two ids,
-- signed in or not. They answer now only when the caller is one of the two
-- (or an admin, or the server); every policy using them passes the caller.
create or replace function public.teacher_may_contact_student(target_student_id uuid, acting_teacher_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select (auth.uid() is null or auth.uid() in (target_student_id, acting_teacher_id) or public.is_admin())
  and exists (
    select 1 from profiles p
    where p.id = target_student_id and p.role = 'student'
  )
  and (
    public.is_admin()
    or exists (
      select 1 from bookings b
      where b.student_id = target_student_id
        and b.teacher_id = acting_teacher_id::text
    )
  );
$$;

create or replace function public.is_pair_blocked(p_teacher_id uuid, p_student_id uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select (auth.uid() is null or auth.uid() in (p_teacher_id, p_student_id) or public.is_admin())
  and exists (
    select 1 from blocked_students bs
    where bs.teacher_id = p_teacher_id and bs.student_id = p_student_id
  );
$$;

-- a shared invite link no longer turns into an account id for anyone
-- signed out (register.html resolves it right after sign-up, signed in)
revoke execute on function public.resolve_referral_code(text) from public, anon;
grant execute on function public.resolve_referral_code(text) to authenticated;

-- === one teacher, one slot at a time (RPC-5, PAY-6, LOGIC-8) ================
-- Two bookings for overlapping (not identical) times could commit at the
-- same moment. The check now takes a per-teacher lock, and looks two days
-- either side (two bookings stored in far-apart time zones).
create or replace function public.enforce_no_overlapping_bookings()
returns trigger
language plpgsql
as $$
declare
  new_start timestamptz;
  new_end timestamptz;
begin

  if new.status = 'cancelled' then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtext('armus-teacher-slots:' || new.teacher_id));

  new_start := (new.lesson_date + new.lesson_time::time) at time zone new.teacher_timezone;
  new_end := new_start + make_interval(mins => coalesce(new.duration_minutes, 50));

  if exists (
    select 1 from bookings b
    where b.teacher_id = new.teacher_id
      and b.id is distinct from new.id
      and b.status <> 'cancelled'
      and b.lesson_date between new.lesson_date - 2 and new.lesson_date + 2
      and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone < new_end
      and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
          + make_interval(mins => coalesce(b.duration_minutes, 50)) > new_start
  ) then
    raise exception using errcode = 'AR001', message = 'overlapping_booking: bu ogretmenin bu saat araliginda baska bir dersi var';
  end if;

  return new;
end;
$$;

-- === level test and error log floods (RPC-6, LOGIC-11, INFRA-8) ============
-- One shared 60-a-minute limit let one script stop everyone's results
-- being saved; the error log's limit was per exact message, so changing
-- one character gave unlimited anonymous rows (and a red status page).
-- Both now count per address too.
alter table public.level_test_results add column if not exists client_ip text;
alter table public.client_errors add column if not exists client_ip text;

create or replace function public.submit_level_test(
  p_level text, p_goal text, p_grammar integer, p_vocabulary integer, p_reading integer,
  p_correct integer, p_skipped integer, p_duration_seconds integer
)
returns table (id uuid, claim_token uuid)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ip text := public.armus_request_ip();
begin
  if v_ip is not null and (select count(*) from level_test_results r
      where r.client_ip = v_ip and r.created_at > now() - interval '10 minutes') >= 10 then
    raise exception 'too many level tests, try again in a few minutes';
  end if;
  if (select count(*) from level_test_results r where r.created_at > now() - interval '1 minute') >= 300 then
    raise exception 'too many level tests, try again in a minute';
  end if;

  return query
  insert into level_test_results (user_id, level, goal, grammar, vocabulary, reading, correct, skipped, duration_seconds, claimed_at, client_ip)
  values (auth.uid(), p_level, nullif(p_goal, ''), p_grammar, p_vocabulary, p_reading, p_correct, p_skipped, p_duration_seconds,
          case when auth.uid() is not null then now() end, v_ip)
  returning level_test_results.id, level_test_results.claim_token;
end;
$$;

-- a result left signed out is claimed only within a day (a shared computer:
-- the next person signing up picked up someone else's level)
create or replace function public.claim_level_test(p_id uuid, p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  if auth.uid() is null then
    return false;
  end if;

  update level_test_results
  set user_id = auth.uid(), claimed_at = now()
  where id = p_id
    and claim_token = p_token
    and user_id is null
    and created_at > now() - interval '1 day';
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

create or replace function public.client_errors_stamp()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.client_ip := public.armus_request_ip();
  new.message := left(new.message, 1000);
  return new;
end;
$$;
drop trigger if exists client_errors_stamp on public.client_errors;
create trigger client_errors_stamp
  before insert on public.client_errors
  for each row execute procedure public.client_errors_stamp();

create or replace function public.client_errors_recent_total()
returns integer
language sql
security definer
stable
set search_path = public
as $$
  select count(*)::int from client_errors
  where created_at > now() - interval '10 minutes'
    and (client_ip is not distinct from public.armus_request_ip());
$$;

drop policy if exists "client_errors_insert_anyone" on public.client_errors;
create policy "client_errors_insert_anyone"
  on public.client_errors for insert
  with check (
    (user_id is null or user_id = auth.uid())
    and public.client_errors_recent_count(message, page_url) < 20
    and public.client_errors_recent_total() < 30
  );

-- === first-lesson answers can't be told apart (RPC-7, LOGIC-9) =============
-- Live totals changed one answer at a time, so a teacher comparing before
-- and after a new student's first lesson learned that student's answers.
-- Totals now count only answers at least a week old, from 5 up.
create or replace function public.teacher_first_lesson_feedback(p_teacher_id text)
returns table (
  responses integer,
  corrected_mistakes_yes integer, corrected_mistakes_n integer,
  asked_goals_yes integer, asked_goals_n integer,
  taught_new_yes integer, taught_new_n integer,
  gave_speaking_time_yes integer, gave_speaking_time_n integer,
  fit_level_yes integer, fit_level_n integer,
  explained_clearly_yes integer, explained_clearly_n integer
)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(*)::integer,
    count(*) filter (where corrected_mistakes)::integer, count(corrected_mistakes)::integer,
    count(*) filter (where asked_goals)::integer, count(asked_goals)::integer,
    count(*) filter (where taught_new)::integer, count(taught_new)::integer,
    count(*) filter (where gave_speaking_time)::integer, count(gave_speaking_time)::integer,
    count(*) filter (where fit_level)::integer, count(fit_level)::integer,
    count(*) filter (where explained_clearly)::integer, count(explained_clearly)::integer
  from first_lesson_feedback
  where teacher_id = p_teacher_id
    and created_at < now() - interval '7 days'
  having count(*) >= 5;
$$;

-- === web push endpoints (EDGE-4, INFRA-6, INFRA-1) =========================
-- An endpoint is a real browser push service, at most 10 per person; and a
-- browser that's already subscribed moves to whoever turns notifications
-- on there now (claim_push_subscription), so the previous account's
-- pushes stop reaching it.
create or replace function public.push_subscriptions_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.endpoint !~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)/' then
    raise exception 'push_endpoint_invalid: not a browser push service';
  end if;
  if tg_op = 'INSERT' and (select count(*) from push_subscriptions where user_id = new.user_id) >= 10 then
    delete from push_subscriptions
    where id in (select id from push_subscriptions where user_id = new.user_id order by created_at asc limit 1);
  end if;
  return new;
end;
$$;
drop trigger if exists push_subscriptions_guard on public.push_subscriptions;
create trigger push_subscriptions_guard
  before insert or update of endpoint on public.push_subscriptions
  for each row execute procedure public.push_subscriptions_guard();

create or replace function public.claim_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  insert into push_subscriptions (user_id, endpoint, p256dh, auth)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth;
end;
$$;
revoke all on function public.claim_push_subscription(text, text, text) from public, anon;
grant execute on function public.claim_push_subscription(text, text, text) to authenticated;

-- === reminders per person; a moved lesson gets its time-change notice ======
-- (EDGE-10, LOGIC-14) One "sent" flag covered both people, so a failed
-- email to one re-sent to both; moving a lesson never reset the
-- daylight-saving notice.
alter table public.bookings add column if not exists reminder_student_sent boolean not null default false;
alter table public.bookings add column if not exists reminder_teacher_sent boolean not null default false;

create or replace function public.bookings_reset_notices_on_move()
returns trigger
language plpgsql
as $$
begin
  new.dst_notice_sent := false;
  new.reminder_student_sent := false;
  new.reminder_teacher_sent := false;
  return new;
end;
$$;
drop trigger if exists bookings_reset_notices_on_move on public.bookings;
create trigger bookings_reset_notices_on_move
  before update of lesson_date, lesson_time on public.bookings
  for each row
  when (old.lesson_date is distinct from new.lesson_date or old.lesson_time is distinct from new.lesson_time)
  execute procedure public.bookings_reset_notices_on_move();

-- === admin actions are logged by the database (AUTH-9) =====================
-- The owners' log only had what admin.html chose to write after an action;
-- the same actions made through the API left no trace.
create or replace function public.log_admin_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  changed text;
  target text;
  label text;
begin
  if auth.uid() is null or not public.is_admin() then
    return new;
  end if;
  if tg_table_name = 'profiles' and new.id = auth.uid() then
    return new;
  end if;
  select string_agg(n.key, ',') into changed
  from jsonb_each(to_jsonb(new)) n
  where n.value is distinct from (to_jsonb(old) -> n.key)
    and n.key not in ('last_active_at', 'is_online', 'updated_at');
  if changed is null then
    return new;
  end if;
  target := coalesce(to_jsonb(new) ->> 'id', '');
  label := case when tg_table_name = 'profiles' then to_jsonb(new) ->> 'name' end;
  insert into admin_actions (admin_name, action, target_type, target_id, target_label, details)
  values ('', 'db_update', tg_table_name, target, label, left(changed, 500));
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['profiles', 'withdrawal_requests', 'disputes', 'attendance_reports', 'message_reports', 'teacher_reports'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_log_admin_change', t);
    execute format('create trigger %I after update on public.%I for each row execute procedure public.log_admin_change()', t || '_log_admin_change', t);
  end loop;
end;
$$;

-- === email verification, enforced by the database too (AUTH-5) =============
-- The site and the app sent an unverified account to the code screen, but
-- nothing on the server checked: a script could sign up with anyone's
-- address and message teachers, open conversations or review. Accounts
-- from before verification existed (2026-09-29, auth.js's cutoff) are
-- exempt, as on the site.
create or replace function public.email_ok(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select p.email_verified or p.created_at < timestamptz '2026-09-29 00:00:00+00'
    from profiles p where p.id = p_uid
  ), false);
$$;
revoke all on function public.email_ok(uuid) from public, anon;
grant execute on function public.email_ok(uuid) to authenticated;

create or replace function public.require_verified_email()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(auth.role(), '') = 'authenticated' and not public.is_admin() and not public.email_ok(auth.uid()) then
    raise exception 'email_not_verified: e-posta adresini doğrulaman gerekiyor';
  end if;
  return new;
end;
$$;

do $$
declare
  t text;
begin
  -- (not referrals: register.html files that right after sign-up, before
  -- the code - its own policy already limits it to brand-new accounts)
  foreach t in array array['messages', 'conversations', 'reviews', 'attendance_reports', 'disputes', 'teacher_reports'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_require_verified_email', t);
    execute format('create trigger %I before insert on public.%I for each row execute procedure public.require_verified_email()', t || '_require_verified_email', t);
  end loop;
end;
$$;

-- === masked_reviews: the reviewer's last lesson, coarsely (LOGIC-10) =======
-- Everyone saw each reviewer's exact last-lesson time (with busy times,
-- when they study). Others now get only "within the last 30 days" (today's
-- date) or nothing - what the app's "Aktif öğreniyor" label needs.
create or replace view public.masked_reviews
as
select
  r.id,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then r.booking_id
  end as booking_id,
  r.teacher_id,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then r.student_id
  end as student_id,
  case
    when auth.uid() = r.student_id then r.student_name
    when auth.uid()::text = r.teacher_id then r.student_name
    when public.is_admin() then r.student_name
    else public.short_display_name(r.student_name)
  end as student_name,
  r.stars,
  r.comment,
  r.created_at,
  (
    select case when p.role = 'student' then nullif(trim(p.country), '') end
    from public.profiles p
    where p.id = r.student_id
  ) as student_country,
  lessons.n as student_lessons,
  case
    when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin() then lessons.last_at
    when lessons.last_at > now() - interval '30 days' then date_trunc('day', now())
  end as student_last_lesson_at,
  (
    select t.goal
    from public.level_test_results t
    where t.user_id = r.student_id and t.goal is not null
    order by t.created_at desc
    limit 1
  ) as student_goal
from public.reviews r
left join lateral (
  select
    count(*)::integer as n,
    max((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) as last_at
  from public.bookings b
  where b.student_id = r.student_id
    and b.teacher_id = r.teacher_id
    and b.status <> 'cancelled'
    and (b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone <= now()
) lessons on true;

grant select on public.masked_reviews to anon, authenticated;
revoke insert, update, delete, truncate, references, trigger on public.masked_reviews from public, anon, authenticated;
