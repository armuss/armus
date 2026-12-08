create or replace function public.enforce_message_edit_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  caller_is_admin boolean := coalesce((select p.is_admin from profiles p where p.id = auth.uid()), false);
begin

  if new.sender_id is distinct from old.sender_id
    or new.conversation_id is distinct from old.conversation_id
    or new.created_at is distinct from old.created_at
    or new.corrected_of_id is distinct from old.corrected_of_id
  then
    raise exception 'message_locked: sender_id, conversation_id, created_at, and corrected_of_id cannot be changed after sending';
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
  end if;

  return new;
end;
$$;