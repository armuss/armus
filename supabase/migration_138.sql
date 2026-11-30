-- ARMUS migration 138: PDF files in chats.
--
-- A student or teacher can send a PDF (a worksheet, homework) in a chat,
-- from the app's "Belge" button and the website's attach button, next to
-- photos, videos and voice messages. It is a message with
-- attachment_type 'file', uploaded into the conversation's own folder of
-- the chat-attachments bucket like every other attachment (the messages
-- trigger, migration_124.sql, already checks that).
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor.

-- 'file' alongside image / video / audio (the constraint from migration_18.sql)
alter table public.messages drop constraint if exists messages_attachment_type_check;
alter table public.messages
  add constraint messages_attachment_type_check
  check (attachment_type in ('image', 'video', 'audio', 'file'));

-- the bucket takes PDFs too (still nothing that could run in a browser:
-- no HTML, SVG or scripts); the 25MB limit stays
update storage.buckets
set allowed_mime_types = array['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime', 'audio/webm', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'application/pdf']
where id = 'chat-attachments';
