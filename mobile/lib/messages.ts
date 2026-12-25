import type { RealtimeChannel } from '@supabase/supabase-js';

import { supabase } from './supabase';
import { tr } from './i18n';

// 'file': a PDF (migration_138.sql)
export type AttachmentType = 'image' | 'video' | 'audio' | 'file';

export type Message = {
  id: string;
  conversationId: string;
  senderId: string;
  body: string;
  // a photo, video or voice message sent from the website (mesajlar.html) -
  // such a message often has no text at all (body '')
  attachmentUrl: string | null;
  attachmentType: AttachmentType | null;
  readAt: string | null;
  createdAt: string;
  // the sender corrected it (within 15 minutes; an admin any time -
  // migration_132.sql) - shown as "(düzenlendi)" like mesajlar.html
  editedAt: string | null;
  // the sender deleted it: no text or attachment left, the chat shows
  // "Bu mesaj silindi" (only admins can still read what it said)
  deletedAt: string | null;
  // migration_139.sql: the message this one answers ("Yanıtla")
  replyToId: string | null;
};

// migration_139.sql: the emoji a message can get, one per person
// (message_reactions' check - the same strings, variation selectors and all)
export const REACTIONS = ['👍', '❤️', '😂', '😮', '🙏', '👏', '🔥'] as const;

export type Reaction = { messageId: string; userId: string; emoji: string };

// how long after sending a student or teacher can still edit
// (messages_enforce_edit_rules, migration_132.sql)
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

export function canEditMessage(message: Message, myId: string | undefined, isAdmin: boolean): boolean {
  return (
    !!myId &&
    message.senderId === myId &&
    !!message.body &&
    !message.deletedAt &&
    (isAdmin || Date.now() - new Date(message.createdAt).getTime() < EDIT_WINDOW_MS)
  );
}

export function canDeleteMessage(message: Message, myId: string | undefined): boolean {
  return !!myId && message.senderId === myId && !message.deletedAt;
}

function mapMessageRow(row: any): Message {
  const url = typeof row.attachment_url === 'string' && /^https:\/\//i.test(row.attachment_url) ? row.attachment_url : null;
  const type =
    row.attachment_type === 'image' || row.attachment_type === 'video' || row.attachment_type === 'audio' || row.attachment_type === 'file'
      ? row.attachment_type
      : null;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    body: row.body || '',
    attachmentUrl: url && type ? url : null,
    attachmentType: url && type ? type : null,
    readAt: row.read_at,
    createdAt: row.created_at,
    editedAt: row.edited_at || null,
    deletedAt: row.deleted_at || null,
    replyToId: row.reply_to_id || null,
  };
}

let channelSeq = 0;
// A realtime topic of its own for every subscription. supabase-js hands
// back the EXISTING channel for a topic it already has, and adding
// listeners to a channel that has already joined throws - so a second
// chat screen for the same conversation (a tapped message notification
// while that chat is open) crashed, and reopening a chat right after
// leaving it could get the old, closing channel and no live messages.
function uniqueTopic(base: string) {
  channelSeq += 1;
  return `${base}-${Date.now().toString(36)}-${channelSeq}`;
}

// The conversation list's preview of a message without text - the
// website's attachmentPreviewLabel (mesajlar.html)
export function attachmentPreviewLabel(type: string | null | undefined) {
  if (type === 'image') return tr("📷 Fotoğraf");
  if (type === 'video') return tr("🎥 Video");
  if (type === 'audio') return tr("🎤 Sesli mesaj");
  if (type === 'file') return tr("📄 Belge");
  return tr("Mesaj");
}

export type Conversation = {
  id: string;
  otherId: string;
  otherName: string;
  otherPhoto: string | null;
  lastMessageText: string | null;
  lastMessageAt: string | null;
  unreadCount: number;
};

// null when the list couldn't be loaded (so the screen can say so instead
// of showing "no messages yet")
export async function getConversations(userId: string): Promise<Conversation[] | null> {
  const { data: conversations, error } = await supabase
    .from('conversations')
    .select('*')
    .or(`student_id.eq.${userId},teacher_id.eq.${userId}`);

  if (error || !conversations) return null;
  if (!conversations.length) return [];

  const otherIds = conversations.map((c: any) => (c.student_id === userId ? c.teacher_id : c.student_id));

  const [{ data: profiles }, { data: previews, error: previewsError }] = await Promise.all([
    // masked_profiles, not the raw profiles table - a teacher's full
    // real name must never be shown to a student (see displayName.ts's
    // shortDisplayName), so a student can't take that name off ARMUS
    // and contact them elsewhere. The raw table only masks nothing -
    // it's RLS-readable here (profiles_select_conversation_partner)
    // precisely because this app used to rely on masking it client-side
    // only, which still ships the real name over the wire in the raw
    // JSON response even though the UI re-shortens it before rendering.
    supabase.from('masked_profiles').select('id, name, photo_url').in('id', otherIds),
    // each conversation's last message and unread count, worked out by
    // the database (migration_89.sql, what messages.js uses). This list
    // used to download every message of every conversation - and the API
    // returns at most 1000 rows, oldest first, so for anyone with more
    // than that the newest messages were cut off: wrong previews, wrong
    // order and unread counts that never showed new messages.
    supabase.rpc('conversation_previews'),
  ]);

  if (previewsError) return null;

  const profileById = Object.fromEntries((profiles || []).map((p: any) => [p.id, p]));
  const previewByConvo = Object.fromEntries((previews || []).map((p: any) => [p.conversation_id, p]));

  return conversations
    .map((c: any) => {
      const otherId = c.student_id === userId ? c.teacher_id : c.student_id;
      const otherProfile = profileById[otherId] || {};
      const preview = previewByConvo[c.id] || null;
      const hasLast = !!(preview && preview.last_message_id);

      return {
        id: c.id,
        otherId,
        // a profile without a name used to crash the whole Messages tab
        // (its first letter is the avatar)
        otherName: otherProfile.name || tr("Kullanıcı"),
        otherPhoto: otherProfile.photo_url || null,
        // neither text nor attachment: it was deleted (migration_132.sql)
        lastMessageText: hasLast
          ? preview.last_message_body ||
            (preview.last_message_attachment_type ? attachmentPreviewLabel(preview.last_message_attachment_type) : tr("🚫 Bu mesaj silindi"))
          : null,
        lastMessageAt: hasLast ? preview.last_message_created_at : null,
        unreadCount: preview ? Number(preview.unread_count) || 0 : 0,
      };
    })
    .sort((a, b) => (b.lastMessageAt || '0').localeCompare(a.lastMessageAt || '0'));
}

// Finds the existing conversation between the current user and
// otherUserId, or creates one. Returns the conversation row, or null if
// it couldn't be created/found.
export async function getOrCreateConversation(
  myId: string,
  myRole: 'student' | 'teacher',
  otherUserId: string
): Promise<{ id: string } | null> {
  const studentId = myRole === 'student' ? myId : otherUserId;
  const teacherId = myRole === 'student' ? otherUserId : myId;

  const { data: existing } = await supabase
    .from('conversations')
    .select('*')
    .eq('student_id', studentId)
    .eq('teacher_id', teacherId)
    .maybeSingle();

  if (existing) return existing as { id: string };

  const { data, error } = await supabase
    .from('conversations')
    .insert({ student_id: studentId, teacher_id: teacherId })
    .select()
    .single();

  if (!error) return data as { id: string };

  // 23505 = unique_violation (student_id, teacher_id): a second tap (or the
  // website) created it between the check above and this insert - it
  // exists now, so open it rather than fail. Same as messages.js.
  if (error.code === '23505') {
    const { data: nowExisting } = await supabase
      .from('conversations')
      .select('*')
      .eq('student_id', studentId)
      .eq('teacher_id', teacherId)
      .maybeSingle();
    if (nowExisting) return nowExisting as { id: string };
  }
  return null;
}

// null when the conversation couldn't be loaded (a failed load used to
// look like an empty conversation)
// The server returns at most 1000 rows per request, and asking oldest
// first meant a conversation past 1000 messages stopped at message 1000:
// the newest ones (the one a notification was about) never showed. Pages
// are read newest first (up to the latest 10,000) and put back in order.
async function fetchNewestFirst(build: () => any, pageSize = 1000, maxPages = 10): Promise<any[] | null> {
  const rows: any[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error || !data) return page === 0 ? null : rows.reverse();
    for (const row of data as any[]) {
      const key: string = row.id || `${row.message_id}:${row.user_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
    if (data.length < pageSize) break;
  }
  return rows.reverse();
}

export async function getMessages(conversationId: string): Promise<Message[] | null> {
  const rows = await fetchNewestFirst(() => supabase
    .from('messages')
    .select('*')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false }));
  return rows ? rows.map(mapMessageRow) : null;
}

// Returns the new message on success, null on a generic failure, or
// "blocked" if the messages_block_contact_sharing DB trigger rejected it
// (see messageViolatesContactPolicy for the client-side check that
// normally catches this first).
export async function sendMessage(
  conversationId: string,
  senderId: string,
  body: string,
  // a file already uploaded into this conversation's folder of
  // chat-attachments (lib/chatMedia.ts) - a voice message has no text
  attachment?: { url: string; type: AttachmentType },
  // the message this one answers (migration_139.sql) - only sent when set
  replyToId?: string | null
): Promise<Message | null | 'blocked'> {
  const { data, error } = await supabase
    .from('messages')
    .insert({
      conversation_id: conversationId,
      sender_id: senderId,
      body,
      ...(attachment ? { attachment_url: attachment.url, attachment_type: attachment.type } : {}),
      ...(replyToId ? { reply_to_id: replyToId } : {}),
    })
    .select()
    .single();

  if (error) {
    return error.message && error.message.includes('contact_sharing_blocked') ? 'blocked' : null;
  }
  return mapMessageRow(data);
}

// Edits one of your own messages. The new message, or why not:
// 'expired' (past the 15 minutes), 'denied', 'deleted', or null.
export async function editMessage(
  messageId: string,
  body: string
): Promise<Message | 'expired' | 'denied' | 'deleted' | null> {
  const { data, error } = await supabase.from('messages').update({ body }).eq('id', messageId).select().single();

  if (error) {
    const text = error.message || '';
    if (text.includes('message_edit_expired')) return 'expired';
    if (text.includes('message_edit_denied')) return 'denied';
    if (text.includes('message_deleted')) return 'deleted';
    if (text.includes('contact_sharing_blocked')) return 'denied';
    return null;
  }
  return mapMessageRow(data);
}

// Deletes one of your own messages (delete_message, migration_132.sql):
// 'deleted' - it stays as "Bu mesaj silindi"; 'removed' - an admin's
// message, gone for good (and its conversation, if it was the only one);
// null if it failed.
export async function deleteMessage(messageId: string): Promise<'deleted' | 'removed' | null> {
  const { data, error } = await supabase.rpc('delete_message', { p_message_id: messageId });
  if (error) return null;
  return data === 'deleted' || data === 'removed' ? data : null;
}

export async function markMessagesRead(conversationId: string, myUserId: string) {
  await supabase
    .from('messages')
    .update({ read_at: new Date().toISOString() })
    .eq('conversation_id', conversationId)
    .neq('sender_id', myUserId)
    .is('read_at', null);
}

// Calls onInsert whenever a new message arrives in this conversation, and
// onUpdate when one changes (edited, deleted by its sender, read).
// onRemove(id) hears an admin's message removed for good - Supabase can't
// filter DELETE events by conversation and only sends the id, so the
// caller just drops that id if it has it. Returns the channel so the
// caller can supabase.removeChannel(channel) when leaving the thread.
// onUpdate's hasBody: false when the event came without the text (the
// database leaves a long text that didn't change out of it) - keep the old
// one. onRejoin: the connection dropped and is back; what was written
// meanwhile isn't sent again, so read the conversation once more.
export function subscribeToMessages(
  conversationId: string,
  onInsert: (message: Message) => void,
  onUpdate?: (message: Message, hasBody: boolean) => void,
  onRemove?: (messageId: string) => void,
  onRejoin?: () => void
): RealtimeChannel {
  let joined = false;
  const filter = `conversation_id=eq.${conversationId}`;
  return supabase
    .channel(uniqueTopic(`messages-${conversationId}`))
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter }, (payload) =>
      onInsert(mapMessageRow(payload.new))
    )
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages', filter }, (payload) =>
      onUpdate?.(mapMessageRow(payload.new), 'body' in payload.new)
    )
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, (payload) => {
      const removedId = (payload.old as { id?: string } | null)?.id;
      if (removedId) onRemove?.(removedId);
    })
    .subscribe((status) => {
      if (status !== 'SUBSCRIBED') return;
      if (joined) onRejoin?.();
      joined = true;
    });
}

// Any new message for this person, in whatever conversation (RLS lets only
// their own through) - the Mesajlar tab reads its list again on each.
export function subscribeToAllMessages(onMessage: () => void): RealtimeChannel {
  let joined = false;
  return supabase
    .channel(uniqueTopic('messages-all'))
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, () => onMessage())
    .subscribe((status) => {
      if (status !== 'SUBSCRIBED') return;
      if (joined) onMessage();
      joined = true;
    });
}

// "Bildir" on the other person's message (message_reports, migration_102.sql),
// with the website's reasons (mesajlar.html). It goes to the ARMUS team.
export type MessageReportReason = 'harassment' | 'spam' | 'other';
export const MESSAGE_REPORT_REASONS: { value: MessageReportReason; label: string }[] = [
  { value: 'harassment', label: 'Taciz / uygunsuz davranış' },
  { value: 'spam', label: 'Spam / istenmeyen içerik' },
  { value: 'other', label: 'Diğer' },
];

export async function reportMessage(
  message: Message,
  conversationId: string,
  reporterId: string,
  reason: MessageReportReason,
  note: string
): Promise<'ok' | 'already' | 'failed'> {
  const row: Record<string, unknown> = {
    message_id: message.id,
    conversation_id: conversationId,
    reporter_id: reporterId,
    reported_user_id: message.senderId,
    reason,
  };
  if (note) row.note = note;
  const { error } = await supabase.from('message_reports').insert(row);
  if (!error) return 'ok';
  return error.code === '23505' ? 'already' : 'failed';
}

// Whether the current user already has a confirmed (non-cancelled) booking
// with otherId - once they do, the contact-sharing restriction lifts
// (migration_16.sql / migration_36.sql, armusHasBookingWithOtherParty).
export async function hasBookingWithOtherParty(
  myId: string,
  myRole: 'student' | 'teacher',
  otherId: string
): Promise<boolean> {
  const studentId = myRole === 'student' ? myId : otherId;
  const teacherId = myRole === 'student' ? otherId : myId;

  const { data, error } = await supabase
    .from('bookings')
    .select('id')
    .eq('student_id', studentId)
    .eq('teacher_id', teacherId)
    // only a confirmed (not cancelled) booking lifts it, like the site
    .eq('status', 'confirmed')
    .limit(1);

  if (error) return false;
  return Boolean(data && data.length);
}

// Same rule as the database's armus_has_contact_info (migration_145.sql),
// which the messages_block_contact_sharing trigger enforces - checked here
// too, so a refused message says why right away. The trigger is what counts;
// this one only has to agree with it: stricter here, it stopped ordinary
// messages ("14.00-15.00", "1000-1500 TL", "signal words") that the server
// allows. Word for word the website's (messages.js).
// No lookbehind and no \p{..}: older Safari and the app's engine lack them.
const CONTACT_START = "(^|[^a-z0-9_çğöşüâîû])";
const CONTACT_END = "(?![a-z0-9_çğöşüâîû])";
const CONTACT_PATTERNS = [
  // an email address, written out or spelled ("ali at gmail dot com")
  "[a-z0-9._%+-]+\\s*(@|\\(at\\)|\\[at\\])\\s*[a-z0-9.-]+\\s*(\\.|\\(dot\\)|\\[dot\\])\\s*[a-z]{2,}",
  CONTACT_START + "(gmail|hotmail|outlook|yahoo|yandex|icloud)\\s*(\\.|dot|nokta)\\s*(com|net)" + CONTACT_END,
  CONTACT_START + "gmail('?(den|im|imden|e|de))" + CONTACT_END,
  // a Turkish mobile number: any signs (not letters) between the groups
  "(^|[^0-9])(\\+?\\s*9\\s*0)?[^0-9a-z]{0,4}0?[^0-9a-z]{0,4}5[0-9]{2}[^0-9a-z]{0,4}[0-9]{3}[^0-9a-z]{0,4}[0-9]{2}[^0-9a-z]{0,4}[0-9]{2}(?![0-9])",
  // outside apps and their links, and "my number" / "my phone"
  CONTACT_START + "(whatsapp|whatsap|watsapp|telegram|instagram|snapchat|viber|skype|discord)",
  CONTACT_START + "(insta|wp)('?(m|im|dan|den|da|de|ya|ye|yi|dayim|deyim|mdan|imden))?" + CONTACT_END,
  CONTACT_START + "(numaram|telefonum)",
  CONTACT_START + "((t|wa)\\.me/|(facebook|linkedin|tiktok)\\.com/|meet\\.google\\.com|zoom\\.us)",
].map(source => new RegExp(source));

export function messageViolatesContactPolicy(text: string): boolean {
  const t = String(text || "")
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad\ufe0f\u20e3]/g, "")
    .replace(/[０-９＠]/g, ch => (ch === "＠" ? "@" : String(ch.charCodeAt(0) - 0xff10)))
    .replace(/[٠-٩]/g, ch => String(ch.charCodeAt(0) - 0x660))
    .replace(/[İIı]/g, "i")
    .replace(/%20/g, " ").replace(/%2B/g, "+").replace(/%40/g, "@")
    .toLowerCase()
    // full dates aren't phone numbers
    .replace(/(^|[^0-9])[0-9]{1,2}[./-][0-9]{1,2}[./-](19|20)[0-9]{2}(?![0-9])/g, "$1 ; ")
    .replace(/(^|[^0-9])(19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2}(?![0-9])/g, "$1 ; ");
  if (CONTACT_PATTERNS.some(pattern => pattern.test(t))) return true;

  // any other run of 10+ digits, once clock times, years and lists
  // ("65, 70, 75") are out of it
  const numbers = t
    .replace(/(^|[^0-9])([01]?[0-9]|2[0-3])[.:][0-5][0-9](?![0-9])/g, "$1 ; ")
    .replace(/(^|[^0-9])(19|20)[0-9]{2}(?![0-9])/g, "$1 ; ")
    .replace(/,\s+/g, " ; ");
  return /([0-9][^0-9a-z;]{0,3}){9,}[0-9]/.test(numbers);
}

// ---------- reactions (migration_139.sql) ----------

/** every reaction in a conversation; [] when they can't be read */
export async function getReactions(conversationId: string): Promise<Reaction[]> {
  const rows = await fetchNewestFirst(() => supabase
    .from('message_reactions')
    .select('message_id, user_id, emoji')
    .eq('conversation_id', conversationId)
    .order('message_id', { ascending: false })
    .order('user_id', { ascending: false }));
  return (rows || []).map((r: any) => ({ messageId: r.message_id, userId: r.user_id, emoji: r.emoji }));
}

/** your reaction to a message (replacing the one you had) */
export async function setReaction(messageId: string, userId: string, emoji: string): Promise<boolean> {
  const { error } = await supabase
    .from('message_reactions')
    .upsert({ message_id: messageId, user_id: userId, emoji }, { onConflict: 'message_id,user_id' });
  return !error;
}

export async function removeReaction(messageId: string, userId: string): Promise<boolean> {
  const { error } = await supabase.from('message_reactions').delete().eq('message_id', messageId).eq('user_id', userId);
  return !error;
}

/** calls onChange when a reaction in this conversation comes, changes or goes */
export function subscribeToReactions(conversationId: string, onChange: () => void): RealtimeChannel {
  const filter = `conversation_id=eq.${conversationId}`;
  return supabase
    .channel(uniqueTopic(`reactions-${conversationId}`))
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'message_reactions', filter }, () => onChange())
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'message_reactions', filter }, () => onChange())
    // a removed row carries only its key, so deletions can't be filtered
    // by conversation: re-read on any
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'message_reactions' }, () => onChange())
    .subscribe();
}
