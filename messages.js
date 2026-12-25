/*
 * ARMUS - real-time messaging between a student and a real (self-
 * registered) teacher. Requires supabase-config.js (armusSupabase)
 * and auth.js (armusGetSession) to be loaded first.
 */

// Finds the existing conversation between the current user and
// otherUserId, or creates one. Returns the conversation row, or false
// if it couldn't be created/found.
async function armusGetOrCreateConversation(otherUserId) {

  const session = await armusGetSession();
  if (!session) return false;

  let asStudent = session.role === "student";
  // an admin can be on either side: with a student it's the other one's
  if (session.is_admin) {
    const { data: other } = await armusSupabase.from("masked_profiles").select("role").eq("id", otherUserId).maybeSingle();
    if (other) asStudent = other.role === "teacher";
  }
  const studentId = asStudent ? session.id : otherUserId;
  const teacherId = asStudent ? otherUserId : session.id;

  const { data: existing } = await armusSupabase
    .from("conversations")
    .select("*")
    .eq("student_id", studentId)
    .eq("teacher_id", teacherId)
    .maybeSingle();

  if (existing) return existing;

  const { data, error } = await armusSupabase
    .from("conversations")
    .insert({ student_id: studentId, teacher_id: teacherId })
    .select()
    .single();

  if (!error) return data;

  // 23505 = unique_violation (student_id, teacher_id) - two near-
  // simultaneous calls for the same pair (two tabs, a double-click) can
  // both pass the "existing" check above before either insert commits;
  // the loser used to just return false here even though the
  // conversation now genuinely exists, leaving that caller stuck with
  // nothing instead of the conversation the other call just created.
  if (error.code === "23505") {
    const { data: nowExisting } = await armusSupabase
      .from("conversations")
      .select("*")
      .eq("student_id", studentId)
      .eq("teacher_id", teacherId)
      .maybeSingle();
    if (nowExisting) return nowExisting;
  }

  return false;
}

// Every conversation the current user is a participant in, newest
// activity first, with the other participant's name/photo attached. A
// failed read gives an empty list with .failed = true.
async function armusGetConversations() {

  const session = await armusGetSession();
  if (!session) return [];

  const { data: conversations, error } = await armusSupabase
    .from("conversations")
    .select("*")
    .or(`student_id.eq.${session.id},teacher_id.eq.${session.id}`);

  if (error) return Object.assign([], { failed: true });
  if (!conversations.length) return [];

  const otherIds = conversations.map(c =>
    c.student_id === session.id ? c.teacher_id : c.student_id
  );

  // migration_89.sql: each conversation's preview (last message) and
  // unread count used to come from fetching EVERY message in EVERY one
  // of the user's conversations, with no limit - this page runs on
  // nearly every page load (the nav bell), so that downloaded a user's
  // entire message history just to show an unread badge. The database
  // now computes both directly, one row per conversation.
  const [{ data: profiles }, { data: previews }] = await Promise.all([
    // masked_profiles (migration_59.sql) - a teacher's `name` already
    // comes back short-formed for a student viewer, so the real full
    // name never reaches the browser (a plain profiles.select used to
    // send it regardless of what mesajlar.html's own render-time
    // truncation did with it, visible to anyone via devtools).
    armusSupabase.from("masked_profiles").select("id, name, photo_url").in("id", otherIds),
    armusSupabase.rpc("conversation_previews"),
  ]);

  const profileById = Object.fromEntries((profiles || []).map(p => [p.id, p]));
  const previewByConvo = Object.fromEntries((previews || []).map(p => [p.conversation_id, p]));

  return conversations
    .map(c => {
      const otherId = c.student_id === session.id ? c.teacher_id : c.student_id;
      const otherProfile = profileById[otherId] || { name: "Kullanıcı", photo_url: null };
      const preview = previewByConvo[c.id] || null;
      const lastMessage = preview && preview.last_message_id
        ? { id: preview.last_message_id, body: preview.last_message_body, attachment_type: preview.last_message_attachment_type, sender_id: preview.last_message_sender_id, created_at: preview.last_message_created_at }
        : null;
      // a message only ever has neither text nor attachment once it has
      // been deleted (migration_132.sql) - every list that previews the
      // last message (this page, the nav bell, the dashboards) says so
      if (lastMessage && !lastMessage.body && !lastMessage.attachment_type) {
        lastMessage.deleted = true;
        lastMessage.body = armusT("messages.deletedPreview", "Bu mesaj silindi");
      }
      const unreadCount = preview ? Number(preview.unread_count) : 0;

      return {
        id: c.id,
        otherId,
        otherName: otherProfile.name,
        otherPhoto: otherProfile.photo_url,
        lastMessage,
        unreadCount,
      };
    })
    .sort((a, b) => {
      const aTime = a.lastMessage ? a.lastMessage.created_at : "0";
      const bTime = b.lastMessage ? b.lastMessage.created_at : "0";
      return bTime.localeCompare(aTime);
    });
}

// The server returns at most 1000 rows per request, and asking oldest
// first meant a conversation past 1000 messages stopped at message 1000:
// everything newer was missing after a reload. Pages are read newest
// first (up to the latest 10,000 messages) and put back in order.
async function armusFetchNewestFirst(build, pageSize = 1000, maxPages = 10) {
  const rows = [];
  const seen = new Set();
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error || !data) return page === 0 ? null : rows.reverse();
    for (const row of data) {
      const key = row.id || `${row.message_id}:${row.user_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
    if (data.length < pageSize) break;
  }
  return rows.reverse();
}

// (a failed read gives an empty list with .failed = true)
async function armusGetMessages(conversationId) {
  const rows = await armusFetchNewestFirst(() => armusSupabase
    .from("messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false }));
  return rows || Object.assign([], { failed: true });
}

// Returns the new message row on success, false if sending failed, or
// the string "blocked" if the messages_block_contact_sharing trigger
// (migration_16.sql) rejected it - see armusMessageViolatesContactPolicy
// for the client-side check that normally catches this first.
//
// options:
//   attachmentUrl/attachmentType - a voice/photo/video attachment
//     (from armusUploadChatAttachment)
async function armusSendMessage(conversationId, body, options = {}) {

  const session = await armusGetSession();
  if (!session) return false;

  const row = { conversation_id: conversationId, sender_id: session.id, body: body || "" };
  if (options.attachmentUrl) {
    row.attachment_url = options.attachmentUrl;
    row.attachment_type = options.attachmentType;
  }

  const { data, error } = await armusSupabase
    .from("messages")
    .insert(row)
    .select()
    .single();

  if (error) {
    return error.message && error.message.includes("contact_sharing_blocked") ? "blocked" : false;
  }
  return data;
}

// Edits a message's text. Returns the updated row on success, false on
// a generic failure, or "denied"/"expired"/"deleted"/"blocked" for the specific
// cases the messages_enforce_edit_rules trigger rejects - only the
// original sender can edit, only within 15 minutes of sending (an
// admin's own messages any time - migration_132.sql), and never once
// deleted. That trigger is the real enforcement; callers should also
// hide the edit affordance client-side once a message ages past that
// window instead of relying on this error.
async function armusEditMessage(messageId, newBody) {

  const { data, error } = await armusSupabase
    .from("messages")
    .update({ body: newBody })
    .eq("id", messageId)
    .select()
    .single();

  if (error) {
    if (error.message && error.message.includes("message_edit_denied")) return "denied";
    if (error.message && error.message.includes("message_edit_expired")) return "expired";
    if (error.message && error.message.includes("message_deleted")) return "deleted";
    if (error.message && error.message.includes("contact_sharing_blocked")) return "blocked";
    return false;
  }
  return data;
}

// Deletes one of the current user's own messages (delete_message,
// migration_132.sql). Returns "deleted" (a student's or teacher's
// message: it stays in the thread as "Bu mesaj silindi", and only admins
// can still read what it said), "removed" (an admin's message: gone for
// good, and its conversation too if it was the only message), or false.
async function armusDeleteMessage(messageId) {

  const { data, error } = await armusSupabase.rpc("delete_message", { p_message_id: messageId });

  if (error) return false;
  return data === "deleted" || data === "removed" ? data : false;
}

// Admin-only (message_edit_history_select_admin): what each of these
// deleted messages said before it was deleted, keyed by message id.
async function armusAdminGetDeletedOriginals(messageIds) {

  if (!messageIds.length) return {};

  const { data, error } = await armusSupabase
    .from("message_edit_history")
    .select("message_id, body, attachment_url, attachment_type, edited_at")
    .in("message_id", messageIds)
    .eq("kind", "delete");

  if (error || !data) return {};
  return Object.fromEntries(data.map(h => [h.message_id, h]));
}

// Reports one of the OTHER party's messages as harassment, spam, or
// something else (migration_102.sql) - the slower "ARMUS looked into
// it" channel, separate from the immediate self-service "Engelle"
// (block) feature. message is a raw row from armusGetMessages/
// appendMessage (needs id/conversation_id/sender_id). reason is
// "harassment" | "spam" | "other". Returns "ok", "already_reported" (the
// unique(message_id, reporter_id) constraint - this exact message was
// already reported by this same person), or false on any other failure.
async function armusReportMessage(message, reason, note) {

  const session = await armusGetSession();
  if (!session) return false;

  const row = {
    message_id: message.id,
    conversation_id: message.conversation_id,
    reporter_id: session.id,
    reported_user_id: message.sender_id,
    reason,
  };
  if (note) row.note = note;

  const { error } = await armusSupabase.from("message_reports").insert(row);

  if (error) return error.code === "23505" ? "already_reported" : false;
  return "ok";
}

// Every message_id the current user has already reported in this one
// conversation - mesajlar.html uses this so the report button correctly
// stays hidden/replaced for an already-reported message across a reload,
// not just for the rest of one session.
async function armusGetMyReportedMessageIds(conversationId) {

  const session = await armusGetSession();
  if (!session) return new Set();

  const { data, error } = await armusSupabase
    .from("message_reports")
    .select("message_id")
    .eq("conversation_id", conversationId)
    .eq("reporter_id", session.id);

  if (error || !data) return new Set();
  return new Set(data.map(r => r.message_id));
}

// Admin-only: every message report, with the reported message's own
// body/attachment nested in - message_reports_select_own_or_admin (RLS)
// is what actually enforces this, a non-admin caller only ever gets
// their own reports back.
async function armusAdminGetAllMessageReports() {

  const { data, error } = await armusSupabase
    .from("message_reports")
    .select("*, message:messages(body, attachment_type, created_at, deleted_at)")
    .order("created_at", { ascending: false });

  if (error || !data) return [];

  // a reported message its sender has since deleted (migration_132.sql):
  // what it said comes from message_edit_history
  const deletedIds = data.filter(r => r.message && r.message.deleted_at).map(r => r.message_id);
  const originals = await armusAdminGetDeletedOriginals([...new Set(deletedIds)]);
  data.forEach(r => {
    if (r.message && originals[r.message_id]) r.message.deleted_original = originals[r.message_id];
  });
  return data;
}

// Admin-only: marks a report reviewed. Returns true on success, false
// on failure.
async function armusAdminResolveMessageReport(reportId) {

  const session = await armusGetSession();
  if (!session) return false;

  const { error } = await armusSupabase
    .from("message_reports")
    .update({ status: "resolved", resolved_at: new Date().toISOString(), resolved_by: session.id })
    .eq("id", reportId);

  return !error;
}

// mirrors the chat-attachments storage bucket's real allowed_mime_types
// (schema.sql) exactly - checking only the image/video/audio PREFIX (the
// old behavior) let a file pass this client-side check and actually
// upload, only to be rejected by Storage's own MIME allow-list, with no
// way for the caller here to tell "unsupported format" apart from a
// generic network/upload failure. A common real case: an iPhone photo
// reported as image/heic - passes a prefix check, but was never in the
// bucket's allow-list.
const ARMUS_CHAT_ATTACHMENT_MIME_TYPES = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/gif": "image",
  "image/webp": "image",
  "video/mp4": "video",
  "video/webm": "video",
  "video/quicktime": "video",
  "audio/webm": "audio",
  "audio/mpeg": "audio",
  "audio/mp4": "audio",
  "audio/ogg": "audio",
  // a PDF (a worksheet, homework) - migration_138.sql
  "application/pdf": "file",
};

function armusAttachmentTypeForFile(file) {
  return ARMUS_CHAT_ATTACHMENT_MIME_TYPES[file.type] || null;
}

// "Ödev Ünite 5.pdf" -> "Odev-Unite-5": letters, digits, - and _ only
function armusSafeFileName(name) {
  const map = { ç: "c", Ç: "C", ğ: "g", Ğ: "G", ı: "i", İ: "I", ö: "o", Ö: "O", ş: "s", Ş: "S", ü: "u", Ü: "U" };
  const ascii = String(name).replace(/\.pdf$/i, "").replace(/[çÇğĞıİöÖşŞüÜ]/g, c => map[c] || c)
    .replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return (ascii || "Belge").slice(0, 60);
}

// the shown name of a chat PDF, from its URL
function armusChatFileName(url) {
  let last = "";
  try { last = decodeURIComponent(String(url).split("?")[0].split("/").pop() || ""); } catch (e) { last = ""; }
  const named = last.includes("--") ? last.slice(last.indexOf("--") + 2) : "";
  return named || "Belge.pdf";
}

// Uploads a photo/video/voice-recording file to the chat-attachments
// bucket and returns { url, type }, or false if the upload failed or
// the file isn't an image/video/audio type. Each path is unique
// (conversation + sender + timestamp), so this never needs upsert.
async function armusUploadChatAttachment(file, conversationId) {

  const session = await armusGetSession();
  if (!session) return false;

  const type = armusAttachmentTypeForFile(file);
  if (!type) return false;

  // letters and digits only: the database takes one plain file name
  const ownExt = file.name && file.name.includes(".") ? file.name.split(".").pop().replace(/[^A-Za-z0-9]/g, "").slice(0, 10) : "";
  const ext = ownExt ? ownExt : (type === "audio" ? "webm" : type === "file" ? "pdf" : "bin");
  // a PDF keeps its name in its path, after "--", so the chat can show it
  // (armusChatFileName; the app does the same, mobile/lib/chatMedia.ts)
  const suffix = type === "file" ? `--${armusSafeFileName(file.name || "")}` : "";
  const path = `${conversationId}/${session.id}-${Date.now()}${suffix}.${ext}`;

  const { error } = await armusSupabase.storage
    .from("chat-attachments")
    .upload(path, file, { contentType: file.type || undefined });

  if (error) return false;

  const { data } = armusSupabase.storage.from("chat-attachments").getPublicUrl(path);
  return { url: data.publicUrl, type };
}

// Same rule as the database's armus_has_contact_info (migration_145.sql),
// which the messages_block_contact_sharing trigger enforces - checked here
// too, so a refused message says why right away. The trigger is what counts;
// this one only has to agree with it: stricter here, it stopped ordinary
// messages ("14.00-15.00", "1000-1500 TL", "signal words") that the server
// allows. tests/messages.test.js holds the same examples for both.
// No lookbehind and no \p{..}: older Safari and the app's engine lack them.
const ARMUS_CONTACT_START = "(^|[^a-z0-9_çğöşüâîû])";
const ARMUS_CONTACT_END = "(?![a-z0-9_çğöşüâîû])";
const ARMUS_CONTACT_PATTERNS = [
  // an email address, written out or spelled ("ali at gmail dot com")
  "[a-z0-9._%+-]+\\s*(@|\\(at\\)|\\[at\\])\\s*[a-z0-9.-]+\\s*(\\.|\\(dot\\)|\\[dot\\])\\s*[a-z]{2,}",
  ARMUS_CONTACT_START + "(gmail|hotmail|outlook|yahoo|yandex|icloud)\\s*(\\.|dot|nokta)\\s*(com|net)" + ARMUS_CONTACT_END,
  ARMUS_CONTACT_START + "gmail('?(den|im|imden|e|de))" + ARMUS_CONTACT_END,
  // a Turkish mobile number: any signs (not letters) between the groups
  "(^|[^0-9])(\\+?\\s*9\\s*0)?[^0-9a-z]{0,4}0?[^0-9a-z]{0,4}5[0-9]{2}[^0-9a-z]{0,4}[0-9]{3}[^0-9a-z]{0,4}[0-9]{2}[^0-9a-z]{0,4}[0-9]{2}(?![0-9])",
  // outside apps and their links, and "my number" / "my phone"
  ARMUS_CONTACT_START + "(whatsapp|whatsap|watsapp|telegram|instagram|snapchat|viber|skype|discord)",
  ARMUS_CONTACT_START + "(insta|wp)('?(m|im|dan|den|da|de|ya|ye|yi|dayim|deyim|mdan|imden))?" + ARMUS_CONTACT_END,
  ARMUS_CONTACT_START + "(numaram|telefonum)",
  ARMUS_CONTACT_START + "((t|wa)\\.me/|(facebook|linkedin|tiktok)\\.com/|meet\\.google\\.com|zoom\\.us)",
].map(source => new RegExp(source));

function armusMessageViolatesContactPolicy(text) {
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
  if (ARMUS_CONTACT_PATTERNS.some(pattern => pattern.test(t))) return true;

  // any other run of 10+ digits, once clock times, years and lists
  // ("65, 70, 75") are out of it
  const numbers = t
    .replace(/(^|[^0-9])([01]?[0-9]|2[0-3])[.:][0-5][0-9](?![0-9])/g, "$1 ; ")
    .replace(/(^|[^0-9])(19|20)[0-9]{2}(?![0-9])/g, "$1 ; ")
    .replace(/,\s+/g, " ; ");
  return /([0-9][^0-9a-z;]{0,3}){9,}[0-9]/.test(numbers);
}

// Whether the current user already has a confirmed (non-cancelled)
// booking with otherId - once they do, the contact-sharing restriction
// lifts (see migration_16.sql/migration_36.sql). This is just the
// friendlier first line (an inline reason instead of a generic insert
// failure) - the DB trigger enforces the real, unbypassable check.
async function armusHasBookingWithOtherParty(otherId) {

  const session = await armusGetSession();
  if (!session) return false;

  const studentId = session.role === "student" ? session.id : otherId;
  const teacherId = session.role === "student" ? otherId : session.id;

  const { data, error } = await armusSupabase
    .from("bookings")
    .select("id")
    .eq("student_id", studentId)
    .eq("teacher_id", teacherId)
    .eq("status", "confirmed")
    .limit(1);

  if (error) return false;
  return Boolean(data && data.length);
}

async function armusMarkMessagesRead(conversationId, myUserId) {
  await armusSupabase
    .from("messages")
    .update({ read_at: new Date().toISOString() })
    .eq("conversation_id", conversationId)
    .neq("sender_id", myUserId)
    .is("read_at", null);
}

// Calls onInsert(messageRow) whenever a new message arrives, and
// onUpdate(messageRow) (optional) whenever one is edited, deleted by
// its sender or its read_at changes, in this conversation. onRemove(id)
// (optional) hears an admin's message being removed for good -
// Supabase can't filter DELETE events by conversation and only sends
// the row's id, so the caller just drops that id if it has it. Returns
// the channel, so the caller can unsubscribe
// (armusSupabase.removeChannel(channel)) when leaving the page/thread.
// ---- reactions (migration_139.sql) ----
// Emoji reactions added in the app (one per person per message). [] when
// they can't be read (the migration not run yet, no connection).
async function armusGetReactions(conversationId) {
  const rows = await armusFetchNewestFirst(() => armusSupabase
    .from("message_reactions")
    .select("message_id, user_id, emoji")
    .eq("conversation_id", conversationId)
    .order("message_id", { ascending: false })
    .order("user_id", { ascending: false }));
  return rows || [];
}

// calls onChange when a reaction in this conversation comes, changes or
// goes (a removed row carries only its key, so deletions aren't filtered)
function armusSubscribeToReactions(conversationId, onChange) {
  return armusSupabase
    .channel(`reactions-${conversationId}-${Date.now().toString(36)}`)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "message_reactions", filter: `conversation_id=eq.${conversationId}` }, () => onChange())
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "message_reactions", filter: `conversation_id=eq.${conversationId}` }, () => onChange())
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "message_reactions" }, () => onChange())
    .subscribe();
}

// onLive (optional): the channel is connected, the first time and again
// after a dropped connection. What was written meanwhile isn't sent again,
// so the caller reads the thread once more.
function armusSubscribeToMessages(conversationId, onInsert, onUpdate, onRemove, onLive) {

  const channel = armusSupabase
    // a fresh topic each time: reopening the same conversation while the
    // previous channel was still leaving got that leaving channel back,
    // and live updates stopped until a reload
    .channel(`messages-${conversationId}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "messages", filter: `conversation_id=eq.${conversationId}` },
      payload => onInsert(payload.new)
    );

  if (onUpdate) {
    channel.on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "messages", filter: `conversation_id=eq.${conversationId}` },
      payload => onUpdate(payload.new)
    );
  }

  if (onRemove) {
    channel.on(
      "postgres_changes",
      { event: "DELETE", schema: "public", table: "messages" },
      payload => payload.old && payload.old.id && onRemove(payload.old.id)
    );
  }

  return channel.subscribe(status => {
    if (status === "SUBSCRIBED" && onLive) onLive();
  });
}

// A new message in any of the user's own conversations (row level security
// decides which ones reach them): the conversation list and its dots.
function armusSubscribeToInbox(onMessage) {
  return armusSupabase
    .channel(`inbox-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, payload => onMessage(payload.new))
    .subscribe();
}
