// ARMUS - emails a 6-digit verification code to the just-registered user,
// via Resend. Called from register.html right after signup succeeds, and
// again whenever the user hits "Kodu tekrar gönder" (resend).
//
// Needs these secrets set (Edge Functions -> Manage secrets):
//   RESEND_API_KEY
// Optional:
//   EMAIL_FROM - defaults to "ARMUS <onboarding@resend.dev>". Resend's
//     onboarding@resend.dev test address only delivers to the Resend
//     account owner's own inbox, so for real users set this to an address
//     on a domain verified in Resend (Resend Dashboard -> Domains). The
//     same domain is used by Supabase Auth's SMTP (reset-password emails).
// SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are
// already injected automatically into every Edge Function.

import { createClient } from "npm:@supabase/supabase-js@2";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("EMAIL_FROM") ?? "ARMUS <onboarding@resend.dev>";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function escapeHtml(str: string) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// This is the one email that can be made to go to somebody who never asked
// for it (sign up with their address), and the name is free text: a whole
// message with a link in it would arrive from ARMUS's own address. Only
// something that looks like a name is used.
function greetingName(name: unknown) {
  const trimmed = String(name || "").trim();
  return /^[\p{L}\p{M} .'’-]{1,60}$/u.test(trimmed) && !/\.\p{L}{2,}/u.test(trimmed) ? ` ${trimmed}` : "";
}

function verificationEmailHtml(name: string, code: string) {
  return `
  <div style="background:#0d0d0f;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:420px;margin:0 auto;background:#1a1712;border:1px solid #2e2a22;border-radius:16px;padding:32px;text-align:center;">
      <div style="font-size:22px;font-weight:800;letter-spacing:-1px;background:linear-gradient(90deg,#e8c777,#b8860b);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:24px;">ARMUS</div>
      <p style="color:#f4f4f2;font-size:14px;margin:0 0 6px;">Merhaba${escapeHtml(greetingName(name))},</p>
      <p style="color:#a3a3a6;font-size:13px;line-height:1.6;margin:0 0 22px;">Hesabını doğrulamak için aşağıdaki kodu gir. Kod 10 dakika geçerli.</p>
      <div style="display:inline-block;background:linear-gradient(90deg,#e8c777,#b8860b);color:#1c1c1e;font-size:28px;font-weight:800;letter-spacing:8px;padding:14px 26px;border-radius:12px;">${code}</div>
      <p style="color:#66666a;font-size:11px;margin:26px 0 0;">Bu isteği sen yapmadıysan bu e-postayı yok sayabilirsin.</p>
    </div>
  </div>`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return jsonResponse({ error: "Giriş yapmalısın." }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );

    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return jsonResponse({ error: "Giriş yapmalısın." }, 401);

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("name, email")
      .eq("id", user.id)
      .single();

    if (!profile?.email) return jsonResponse({ error: "Profil bulunamadı." }, 400);

    // crypto.getRandomValues, not Math.random (not meant for secrets)
    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

    // Checks the 45s resend cooldown and the 8-per-day cap (profiles.email
    // is set at signup from whatever the signup form was given, never
    // re-verified against an inbox first - anyone can sign up with a
    // victim's email and use this endpoint as a free email-bomb cannon
    // against them without the cap) and inserts the new code, all
    // atomically under an advisory lock (migration_78.sql) - a plain
    // select-then-insert here let two concurrent requests both slip past
    // the cooldown by both reading the same prior state before either
    // insert landed.
    const { data: claimResult, error: claimError } = await supabaseAdmin.rpc("claim_verification_send", {
      p_user_id: user.id,
      p_code: code,
      p_expires_at: expiresAt,
    });

    if (claimError) {
      console.error("claim_verification_send failed", claimError);
      return jsonResponse({ error: "Kod gönderilemedi. Lütfen tekrar dene." }, 500);
    }
    if (claimResult === "cooldown") {
      return jsonResponse({ error: "Çok sık istek gönderdin, biraz sonra tekrar dene." }, 429);
    }
    if (claimResult === "daily_cap") {
      return jsonResponse({ error: "Bugün için çok fazla kod istendi. Lütfen yarın tekrar dene." }, 429);
    }

    let delivered = false;
    try {
      const resendResp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: FROM_EMAIL,
          to: profile.email,
          subject: "ARMUS doğrulama kodun",
          html: verificationEmailHtml(profile.name, code),
        }),
      });
      delivered = resendResp.ok;
      if (!delivered) console.error("resend send failed", await resendResp.text());
    } catch (err) {
      console.error("resend send threw", err);
    }

    if (!delivered) {
      // a code nobody received doesn't use up the wait or the daily limit
      const { error: dropError } = await supabaseAdmin
        .from("email_verifications").delete().eq("user_id", user.id).eq("code", code);
      if (dropError) console.error("dropping the undelivered code failed", dropError);
      return jsonResponse({ error: "E-posta gönderilemedi." }, 500);
    }

    return jsonResponse({ ok: true });

  } catch (err) {
    console.error(err);
    return jsonResponse({ error: "Beklenmeyen bir hata oluştu." }, 500);
  }
});
