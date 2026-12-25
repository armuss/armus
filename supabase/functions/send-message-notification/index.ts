// ARMUS - emails "you've got a new message" to whichever participant did
// NOT send it, via Resend. Fired by the messages_notify_new_message
// trigger (migration_62.sql) right after every message insert - never
// called directly by the site itself.
//
// IMPORTANT: after deploying this function, go to its Settings and turn
// OFF "Verify JWT" (Enforce JWT Verification) - the trigger's HTTP call
// carries no Supabase auth token, same as payment-callback.
//
// Since Verify JWT is off, anyone who guessed a real message_id could
// otherwise call this function directly and force a re-send - the
// TRIGGER_SECRET header check below closes that: the trigger (migration_62.sql)
// sends this same secret in a header, and requests without it are rejected.
//
// Needs these secrets set (Edge Functions -> Manage secrets) - already
// configured for the other email-sending functions, reused here as-is:
//   RESEND_API_KEY
//   TRIGGER_SECRET - shared with migration_62.sql's trigger function, see
//     migration_65.sql for how it's set on the database side
// Optional:
//   EMAIL_FROM - defaults to "ARMUS <onboarding@resend.dev>"
//   SITE_URL - defaults to "https://armus.com.tr"
//
// One email per burst: a message isn't mailed when the same person sent
// another one in this conversation in the 10 minutes before it that is
// still unread - that one was mailed (or belongs to a burst that was).
// Every message still gets its phone/browser notification.

import { createClient } from "npm:@supabase/supabase-js@2";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const TRIGGER_SECRET = Deno.env.get("TRIGGER_SECRET") ?? "";
const FROM_EMAIL = Deno.env.get("EMAIL_FROM") ?? "ARMUS <onboarding@resend.dev>";
const SITE_URL = (Deno.env.get("SITE_URL") ?? "https://armus.com.tr").replace(/\/$/, "");

function escapeHtml(str: string) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// A teacher's full real name is never shown to a student anywhere -
// only "Ahmet Y." (see auth.js armusShortDisplayName) - so a student
// can't take that name off ARMUS and look the teacher up elsewhere,
// bypassing the platform. Applied below only when the recipient is the
// student (i.e. the sender is their teacher) - never to a student's own
// name shown to their teacher.
function shortDisplayName(fullName: string) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "Öğretmen";
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

// mirrors mesajlar.html's attachmentPreviewLabel
function attachmentPreviewLabel(type: string | null) {
  if (type === "image") return "📷 Fotoğraf";
  if (type === "video") return "🎥 Video";
  if (type === "audio") return "🎤 Sesli mesaj";
  if (type === "file") return "📄 Belge";
  return "Mesaj";
}

function newMessageEmailHtml(recipientName: string, senderName: string, preview: string) {
  return `
  <div style="background:#0d0d0f;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:440px;margin:0 auto;background:#1a1712;border:1px solid #2e2a22;border-radius:16px;padding:32px;text-align:center;">
      <div style="font-size:22px;font-weight:800;letter-spacing:-1px;background:linear-gradient(90deg,#e8c777,#b8860b);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:24px;">ARMUS</div>
      <p style="color:#f4f4f2;font-size:14px;margin:0 0 6px;">Merhaba ${escapeHtml(recipientName)},</p>
      <p style="color:#a3a3a6;font-size:13px;line-height:1.6;margin:0 0 18px;">
        <strong style="color:#f4f4f2;">${escapeHtml(senderName)}</strong> sana bir mesaj gönderdi:
      </p>
      <div style="background:#0d0d0f;border:1px solid #2e2a22;border-radius:12px;padding:14px 18px;color:#d4d4d6;font-size:13px;text-align:left;margin:0 0 22px;">
        ${escapeHtml(preview)}
      </div>
      <a href="${SITE_URL}/mesajlar.html" style="display:inline-block;background:linear-gradient(90deg,#e8c777,#b8860b);color:#1c1c1e;font-size:14px;font-weight:700;padding:13px 26px;border-radius:12px;text-decoration:none;">Mesajı Gör</a>
      <p style="color:#66666a;font-size:11px;margin:26px 0 0;">Bu mesaja bu e-postadan cevap veremezsin, ARMUS üzerinden yazışmaya devam et.</p>
    </div>
  </div>`;
}

async function sendEmail(to: string, subject: string, html: string) {
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM_EMAIL, to, subject, html }),
  });
  if (!resp.ok) console.error("resend send failed", to, await resp.text());
}

Deno.serve(async (req) => {
  try {
    if (!TRIGGER_SECRET || req.headers.get("x-armus-trigger-secret") !== TRIGGER_SECRET) {
      return new Response("unauthorized", { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const messageId = body.message_id;
    if (!messageId) return new Response("missing message_id", { status: 400 });

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: message } = await supabaseAdmin
      .from("messages")
      .select("*")
      .eq("id", messageId)
      .maybeSingle();

    if (!message) return new Response("skip", { status: 200 });

    const { count: justBefore } = await supabaseAdmin
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", message.conversation_id)
      .eq("sender_id", message.sender_id)
      .neq("id", message.id)
      .is("read_at", null)
      .lte("created_at", message.created_at)
      .gte("created_at", new Date(Date.parse(message.created_at) - 10 * 60_000).toISOString());
    if (justBefore) return new Response("skip", { status: 200 });

    const { data: conversation } = await supabaseAdmin
      .from("conversations")
      .select("student_id, teacher_id")
      .eq("id", message.conversation_id)
      .maybeSingle();

    if (!conversation) return new Response("skip", { status: 200 });

    const recipientId = conversation.student_id === message.sender_id
      ? conversation.teacher_id
      : conversation.student_id;

    const [{ data: recipient }, { data: sender }] = await Promise.all([
      supabaseAdmin.from("profiles").select("email, name").eq("id", recipientId).maybeSingle(),
      supabaseAdmin.from("profiles").select("name").eq("id", message.sender_id).maybeSingle(),
    ]);

    if (!recipient?.email) return new Response("skip", { status: 200 });

    const preview = message.body ? message.body.slice(0, 200) : attachmentPreviewLabel(message.attachment_type);

    const recipientIsStudent = recipientId === conversation.student_id;
    const senderDisplayName = sender?.name
      ? (recipientIsStudent ? shortDisplayName(sender.name) : sender.name)
      : "Bir kullanıcı";

    await sendEmail(
      recipient.email,
      "Yeni bir mesajın var | ARMUS",
      newMessageEmailHtml(recipient.name, senderDisplayName, preview),
    );

    return new Response("sent", { status: 200 });

  } catch (err) {
    console.error(err);
    return new Response("error", { status: 500 });
  }
});
