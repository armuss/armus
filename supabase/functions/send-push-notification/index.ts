// ARMUS - sends a real Web Push notification (RFC8291 payload
// encryption + RFC8292 VAPID auth) to every device a user has
// subscribed from (push_subscriptions, migration_98.sql). Implemented
// directly against the Web Crypto API (crypto.subtle) that Deno,
// browsers, and Node's crypto.webcrypto all share identically - no
// npm "web-push" dependency, since that package leans on Node's legacy
// crypto.createECDH()/http(s).Agent internals that are a much less
// certain fit for Deno's npm compatibility layer than a few dozen lines
// of spec-standard Web Crypto calls.
//
// Fired by two triggers (migration_98.sql): bookings_notify_push (a new
// booking) and notify_new_message (a new message, alongside the
// existing email trigger), by send-lesson-reminder ("lesson_reminder",
// both sides of a lesson starting within the hour) and by delete-account
// ("student_account_deleted": a student deleted their account, which
// took their upcoming lessons with this teacher with it - the bookings
// are gone by then, so the caller passes the name and the count) - never
// called directly by the site.
//
// Also reaches the ARMUS phone app: every phone signed in to the
// recipient's account (expo_push_tokens, migration_111.sql) gets the
// same notification through Expo's push service, with data.path - the
// app screen a tap opens. Browser push and phone push are independent:
// without the VAPID secrets only the phones get it.
//
// IMPORTANT: after deploying this function, go to its Settings and turn
// OFF "Verify JWT" (Enforce JWT Verification) - the trigger's HTTP call
// carries no Supabase auth token, same as every other trigger-fired
// function in this project.
//
// Needs these secrets set (Edge Functions -> Manage secrets):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (both base64url, see the
//     deployment instructions - generate once, never rotate casually:
//     every existing subscription was made against the public key the
//     browser was given at subscribe time)
//   VAPID_SUBJECT - a "mailto:you@example.com" or site URL some push
//     services use to contact the sender if something's wrong
//   TRIGGER_SECRET - already configured for the other trigger-fired
//     functions, reused here as-is
// Optional:
//   EXPO_ACCESS_TOKEN - only if "enhanced push security" is turned on for
//     the app in Expo's dashboard
//   SITE_URL - defaults to "https://armus.com.tr"

import { createClient } from "npm:@supabase/supabase-js@2";

const TRIGGER_SECRET = Deno.env.get("TRIGGER_SECRET") ?? "";
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:support@armus.com.tr";
const EXPO_ACCESS_TOKEN = Deno.env.get("EXPO_ACCESS_TOKEN") ?? "";
const SITE_URL = (Deno.env.get("SITE_URL") ?? "https://armus.com.tr").replace(/\/$/, "");

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

// A teacher's full name is never shown to a student (see
// send-lesson-reminder's copy) - "Ahmet Y." instead.
function shortDisplayName(fullName: string) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "Öğretmen";
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

// ==== RFC8291/RFC8292 Web Push, pure Web Crypto ====
// Verified against the `web-push`/`http_ece` reference libraries' own
// encrypt/decrypt and VAPID signing during development (byte-for-byte
// round trip) - see the PR description for how.

const subtle = crypto.subtle;

function b64urlToBytes(b64url: string) {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToB64url(bytes: Uint8Array) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) {
  const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

// encrypts `plaintextBytes` for one PushSubscription (its p256dh/auth
// keys, both base64url as stored in push_subscriptions) into the
// aes128gcm body the Push protocol expects on the wire.
async function encryptPushPayload(p256dhB64url: string, authB64url: string, plaintextBytes: Uint8Array) {
  const receiverPublicKeyBytes = b64urlToBytes(p256dhB64url);
  const authSecret = b64urlToBytes(authB64url);

  const receiverPublicKey = await subtle.importKey(
    "raw", receiverPublicKeyBytes, { name: "ECDH", namedCurve: "P-256" }, false, [],
  );

  const senderKeyPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const senderPublicKeyBytes = new Uint8Array(await subtle.exportKey("raw", senderKeyPair.publicKey));

  const sharedSecret = new Uint8Array(
    await subtle.deriveBits({ name: "ECDH", public: receiverPublicKey }, senderKeyPair.privateKey, 256),
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));

  const authInfo = new Uint8Array([
    ...new TextEncoder().encode("WebPush: info\0"),
    ...receiverPublicKeyBytes,
    ...senderPublicKeyBytes,
  ]);
  const prk = await hkdf(authSecret, sharedSecret, authInfo, 32);

  const cek = await hkdf(salt, prk, new TextEncoder().encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, prk, new TextEncoder().encode("Content-Encoding: nonce\0"), 12);

  // aes128gcm record: plaintext + delimiter (0x02) + padding (none here)
  const padded = new Uint8Array(plaintextBytes.length + 1);
  padded.set(plaintextBytes, 0);
  padded[plaintextBytes.length] = 0x02;

  const aesKey = await subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const encrypted = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded));

  // header: salt(16) | record size(4, big-endian) | keyid length(1) | keyid (sender's public key, 65 bytes)
  const rs = 4096;
  const header = new Uint8Array(16 + 4 + 1 + senderPublicKeyBytes.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs, false);
  header[20] = senderPublicKeyBytes.length;
  header.set(senderPublicKeyBytes, 21);

  const result = new Uint8Array(header.length + encrypted.length);
  result.set(header, 0);
  result.set(encrypted, header.length);
  return result;
}

async function signVapidJwt(audience: string) {
  const header = { typ: "JWT", alg: "ES256" };
  const payload = { aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT };
  const encode = (obj: unknown) => bytesToB64url(new TextEncoder().encode(JSON.stringify(obj)));
  const signingInput = `${encode(header)}.${encode(payload)}`;

  const privateKeyBytes = b64urlToBytes(VAPID_PRIVATE_KEY);
  const publicKeyBytes = b64urlToBytes(VAPID_PUBLIC_KEY);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    d: bytesToB64url(privateKeyBytes),
    x: bytesToB64url(publicKeyBytes.slice(1, 33)),
    y: bytesToB64url(publicKeyBytes.slice(33, 65)),
    ext: true,
  };
  const privateKey = await subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(signingInput),
  );

  return `${signingInput}.${bytesToB64url(new Uint8Array(sig))}`;
}

// the browsers' own push services - the same list push_subscriptions
// accepts (migration_142.sql); a stored endpoint anywhere else is never
// called (the function would otherwise POST to any URL put in that table)
const PUSH_HOST = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)$/;

function isPushServiceUrl(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.port && PUSH_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

async function sendWebPush(
  subscription: { endpoint: string; p256dh: string; auth: string },
  payload: Record<string, unknown>,
  ttlSeconds = 604800,
) {
  if (!isPushServiceUrl(subscription.endpoint)) {
    return new Response(null, { status: 410 });
  }
  const body = await encryptPushPayload(
    subscription.p256dh, subscription.auth, new TextEncoder().encode(JSON.stringify(payload)),
  );
  const audience = new URL(subscription.endpoint).origin;
  const jwt = await signVapidJwt(audience);

  return await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      TTL: String(ttlSeconds),
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Authorization: `vapid t=${jwt}, k=${VAPID_PUBLIC_KEY}`,
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
}

// One notification, one person.
// url: where the browser notification opens; path: the app screen.
// ttl: seconds after which it isn't worth showing anymore ("starts in an
// hour" on a phone that was off all day)
type Notice = { userId: string; title: string; body: string; url: string; path: string; ttl?: number };

// Expo's push service takes up to 100 messages per request and answers
// with one ticket per message, in the same order.
async function sendExpoPush(supabaseAdmin: any, notices: Notice[]) {
  const userIds = [...new Set(notices.map((n) => n.userId))];
  const { data: tokens } = await supabaseAdmin
    .from("expo_push_tokens").select("token, user_id").in("user_id", userIds);
  if (!tokens || !tokens.length) return;

  const messages = notices.flatMap((n) =>
    tokens.filter((t: any) => t.user_id === n.userId).map((t: any) => ({
      to: t.token,
      title: n.title,
      body: n.body,
      data: { path: n.path },
      sound: "default",
      channelId: "default",
      priority: "high",
      ...(n.ttl ? { ttl: n.ttl } : {}),
    }))
  );

  for (let i = 0; i < messages.length; i += 100) {
    const batch = messages.slice(i, i + 100);
    try {
      const resp = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${EXPO_ACCESS_TOKEN}` } : {}),
        },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        console.error("expo push failed", resp.status, await resp.text());
        continue;
      }
      const result = await resp.json().catch(() => ({}));
      const tickets: any[] = Array.isArray(result?.data) ? result.data : [];
      // the app was uninstalled / the token is no longer valid - stop
      // sending to it (same as a 404/410 browser subscription below)
      const gone = tickets
        .map((ticket, j) => (ticket?.details?.error === "DeviceNotRegistered" ? batch[j]?.to : null))
        .filter(Boolean);
      if (gone.length) await supabaseAdmin.from("expo_push_tokens").delete().in("token", gone);
      tickets.forEach((ticket, j) => {
        if (ticket?.status === "error" && ticket?.details?.error !== "DeviceNotRegistered") {
          console.error("expo push ticket error", batch[j]?.to, ticket.message);
        }
      });
    } catch (err) {
      console.error("expo push threw", err);
    }
  }
}

async function sendBrowserPush(supabaseAdmin: any, notices: Notice[]) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;

  for (const n of notices) {
    const { data: subscriptions } = await supabaseAdmin
      .from("push_subscriptions").select("*").eq("user_id", n.userId);
    if (!subscriptions || !subscriptions.length) continue;

    await Promise.all(subscriptions.map(async (sub: any) => {
      try {
        const resp = await sendWebPush(sub, { title: n.title, body: n.body, url: n.url }, n.ttl);
        // 404/410 = the push service says this subscription is gone for
        // good (browser uninstalled, storage cleared, etc) - clean it up
        // so it doesn't keep getting retried on every future notification
        if (resp.status === 404 || resp.status === 410) {
          await supabaseAdmin.from("push_subscriptions").delete().eq("id", sub.id);
        } else if (!resp.ok) {
          console.error("push send failed", sub.endpoint, resp.status, await resp.text());
        }
      } catch (err) {
        console.error("push send threw", sub.endpoint, err);
      }
    }));
  }
}

Deno.serve(async (req) => {
  try {
    if (!TRIGGER_SECRET || req.headers.get("x-armus-trigger-secret") !== TRIGGER_SECRET) {
      return new Response("unauthorized", { status: 401 });
    }

    const body = await req.json().catch(() => ({}));

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const notices: Notice[] = [];

    if (body.type === "booking_new") {
      const { data: booking } = await supabaseAdmin
        .from("bookings").select("*").eq("id", body.booking_id).maybeSingle();

      if (!booking || !isUuid(booking.teacher_id)) return new Response("skip", { status: 200 });

      notices.push({
        userId: booking.teacher_id,
        title: "Yeni ders rezervasyonu",
        body: `${booking.student_name} - ${booking.lesson_date} ${booking.lesson_time}`,
        url: `${SITE_URL}/dashboard.html?panel=bookings`,
        // the teacher's "Bugün" tab lists every upcoming lesson
        path: "/",
      });

    } else if (body.type === "message_new") {
      const { data: message } = await supabaseAdmin
        .from("messages").select("*").eq("id", body.message_id).maybeSingle();

      if (!message) return new Response("skip", { status: 200 });

      const { data: conversation } = await supabaseAdmin
        .from("conversations").select("student_id, teacher_id").eq("id", message.conversation_id).maybeSingle();

      if (!conversation) return new Response("skip", { status: 200 });

      const fromTeacher = conversation.teacher_id === message.sender_id;
      const targetUserId = fromTeacher ? conversation.student_id : conversation.teacher_id;
      if (!targetUserId) return new Response("skip", { status: 200 });

      const { data: sender } = await supabaseAdmin
        .from("profiles").select("name").eq("id", message.sender_id).maybeSingle();

      const senderName = sender?.name ? (fromTeacher ? shortDisplayName(sender.name) : sender.name) : "Bir kullanıcı";
      notices.push({
        userId: targetUserId,
        title: `${senderName} sana mesaj gönderdi`,
        body: message.body ? message.body.slice(0, 120) : "Yeni bir mesaj",
        // the conversation it's about: without it the page opens on the
        // newest one, which can be somebody else's
        url: `${SITE_URL}/mesajlar.html?c=${message.conversation_id}`,
        path: `/chat/${message.conversation_id}?otherName=${encodeURIComponent(senderName)}`,
      });

    } else if (body.type === "lesson_reminder") {
      const { data: booking } = await supabaseAdmin
        .from("bookings").select("*").eq("id", body.booking_id).maybeSingle();

      if (!booking || booking.status !== "confirmed") return new Response("skip", { status: 200 });

      // sent 50-70 minutes before the lesson (send-lesson-reminder) - "in
      // about an hour" instead of a clock time, which would be the
      // teacher's zone and could be wrong for the student
      const url = `${SITE_URL}/class.html?booking=${booking.id}`;
      if (booking.student_id) {
        notices.push({
          userId: booking.student_id,
          title: "Dersin yaklaşıyor",
          body: `${shortDisplayName(booking.teacher_name)} ile dersin yaklaşık 1 saat sonra başlıyor.`,
          url,
          path: "/lessons",
          ttl: 3600,
        });
      }
      if (isUuid(booking.teacher_id)) {
        notices.push({
          userId: booking.teacher_id,
          title: "Dersin yaklaşıyor",
          body: `${booking.student_name} ile dersin yaklaşık 1 saat sonra başlıyor.`,
          url,
          path: "/",
          ttl: 3600,
        });
      }

    } else if (body.type === "student_account_deleted") {
      // only delete-account sends this (the trigger secret above), after
      // the student's account and bookings are already gone
      const count = Math.max(1, Math.min(500, Number(body.count) || 1));
      const studentName = String(body.student_name || "Bir öğrencin").slice(0, 80);
      if (!isUuid(body.teacher_id)) return new Response("skip", { status: 200 });
      notices.push({
        userId: body.teacher_id,
        title: "Bir öğrencin hesabını sildi",
        body: count === 1
          ? `${studentName} hesabını sildi; seninle olan bir dersi iptal oldu.`
          : `${studentName} hesabını sildi; seninle olan ${count} dersi iptal oldu.`,
        url: `${SITE_URL}/dashboard.html?panel=bookings`,
        path: "/",
      });

    } else {
      return new Response("unknown type", { status: 200 });
    }

    if (!notices.length) return new Response("skip", { status: 200 });

    await Promise.all([sendExpoPush(supabaseAdmin, notices), sendBrowserPush(supabaseAdmin, notices)]);

    return new Response("sent", { status: 200 });

  } catch (err) {
    console.error(err);
    return new Response("error", { status: 500 });
  }
});
