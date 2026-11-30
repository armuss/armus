-- ARMUS migration 139: replies and emoji reactions in chats.
--
-- Holding a message in the app opens a menu (design 2): an emoji
-- reaction, "Yanıtla" (answer that message), "Kopyala", and on your own
-- message "Düzenle" / "Sil". The website shows the reactions and the
-- answered message too.
--
--   1. messages.reply_to_id - the message this one answers, in the same
--      conversation, set when sending and never changed after
--   2. message_reactions - one emoji per person per message, from a fixed
--      set; only the two people of the conversation see or add them
--
-- Run this whole file once in Supabase Dashboard -> SQL Editor.

-- --- 1. replies -------------------------------------------------------------

alter table public.messages
  add column if not exists reply_to_id uuid references public.messages(id) on delete set null;

create or replace function public.enforce_message_reply()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    -- set when sending only; it may still become null (the answered
    -- message removed for good by an admin)
    if new.reply_to_id is distinct from old.reply_to_id and new.reply_to_id is not null then
      raise exception 'message_locked: reply_to_id cannot be changed after sending';
    end if;
    return new;
  end if;

  if new.reply_to_id is not null and not exists (
    select 1 from messages m
    where m.id = new.reply_to_id
      and m.conversation_id = new.conversation_id
  ) then
    raise exception 'reply_invalid: a reply must answer a message in the same conversation';
  end if;

  return new;
end;
$$;

drop trigger if exists messages_enforce_reply on public.messages;
create trigger messages_enforce_reply
  before insert or update of reply_to_id on public.messages
  for each row execute function public.enforce_message_reply();

-- --- 2. reactions -----------------------------------------------------------

create table if not exists public.message_reactions (
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  -- copied from the message by the trigger below, never taken from the
  -- app (the live updates are filtered by it)
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  emoji text not null check (emoji in ('👍', '❤️', '😂', '😮', '🙏', '👏', '🔥')),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id)
);

create index if not exists message_reactions_conversation_idx on public.message_reactions (conversation_id);

create or replace function public.message_reactions_fill()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- a reaction belongs to a message that's still there (not deleted)
  select m.conversation_id into new.conversation_id
  from messages m
  where m.id = new.message_id and m.deleted_at is null;

  if new.conversation_id is null then
    raise exception 'reaction_invalid: no such message';
  end if;

  if tg_op = 'UPDATE' and (new.message_id is distinct from old.message_id or new.user_id is distinct from old.user_id) then
    raise exception 'reaction_locked: only the emoji can change';
  end if;

  new.created_at := now();
  return new;
end;
$$;

drop trigger if exists message_reactions_fill on public.message_reactions;
create trigger message_reactions_fill
  before insert or update on public.message_reactions
  for each row execute function public.message_reactions_fill();

alter table public.message_reactions enable row level security;

drop policy if exists "message_reactions_select_participant" on public.message_reactions;
create policy "message_reactions_select_participant"
  on public.message_reactions for select
  using (
    public.is_admin()
    or exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
    )
  );

-- your own, in a conversation you're part of, not blocked, not banned
drop policy if exists "message_reactions_insert_own" on public.message_reactions;
create policy "message_reactions_insert_own"
  on public.message_reactions for insert
  with check (
    user_id = auth.uid()
    and coalesce((select is_banned from profiles where id = auth.uid()), false) = false
    and exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
        and not public.is_pair_blocked(c.teacher_id, c.student_id)
    )
  );

drop policy if exists "message_reactions_update_own" on public.message_reactions;
create policy "message_reactions_update_own"
  on public.message_reactions for update
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from conversations c
      where c.id = conversation_id
        and (c.student_id = auth.uid() or c.teacher_id = auth.uid())
        and not public.is_pair_blocked(c.teacher_id, c.student_id)
    )
  );

drop policy if exists "message_reactions_delete_own" on public.message_reactions;
create policy "message_reactions_delete_own"
  on public.message_reactions for delete
  using (user_id = auth.uid());

-- live in the open chat
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'message_reactions'
  ) then
    alter publication supabase_realtime add table public.message_reactions;
  end if;
end;
$$;
