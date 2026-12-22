// ARMUS - sign-in, routed through a temporary per-email throttle
// (login_attempts / reserve_login_attempt / resolve_login_attempt,
// migration_99.sql) instead of calling Supabase Auth's
// signInWithPassword directly from the client, which had no limit at
// all on how many passwords could be tried against one email.
//
// Called by armusSignIn (auth.js) on every login attempt, authenticated
// or not - this IS the pre-auth entry point, so it needs no user JWT.
//
// IMPORTANT: after deploying this function, go to its Settings and turn
// OFF "Verify JWT" (Enforce JWT Verification) - same reasoning as
// send-verification-email/verify-email-code, both also called before
// any session exists.
//
// Needs no secrets beyond what's already injected into every Edge
// Function (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).
//
// Does NOT rely on this Edge Function's own Deno.env.get("SUPABASE_ANON_KEY")
// for the GoTrue call below - that broke login outright in production
// (every attempt failed, even with a correct password) even with
// "Verify JWT" off, most likely because this project has since rotated
// to Supabase's newer publishable/secret API key format and the
// auto-injected SUPABASE_ANON_KEY no longer resolves to a key GoTrue's
// token endpoint accepts. The client instead sends its own anon key
// (anon_key below) - ARMUS_SUPABASE_ANON_KEY is already fully public
// (embedded in every page's supabase-config.js), so this costs nothing,
// and it's guaranteed to be the exact same key every other Supabase call
// on the site already authenticates successfully with.
//
// migration_112.sql: every successful sign-in is recorded with its IP
// (sign_in_events, kept 90 days) - a teacher and a student of theirs
// signing in from the same IP is a fraud flag for the admin
// (admin_fraud_flags). Never blocks the sign-in itself.

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });

  try {
    const body = await req.json().catch(() => ({}));
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const anonKey = typeof body.anon_key === "string" && body.anon_key ? body.anon_key : "";
    // Cloudflare Turnstile's token (captcha.js on the site, Captcha in the
    // app). Once Supabase Auth's CAPTCHA protection is on, GoTrue refuses a
    // password sign-in without one; before that it is simply ignored.
    const captchaToken = typeof body.captcha_token === "string" && body.captcha_token.length <= 4096
      ? body.captcha_token
      : "";

    if (!email || !password) {
      return jsonResponse({ error: "E-posta ve şifre gerekli." }, 400);
    }
    if (!anonKey) {
      return jsonResponse({ error: "Giriş yapılamadı. Lütfen tekrar dene." }, 400);
    }

    const supabaseAdmin = createClient(
      SUPABASE_URL,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // the last x-forwarded-for entry is the one our own edge network added
    // (the first is whatever the caller claims) - same as create-payment
    const ip = req.headers.get("x-forwarded-for")?.split(",").pop()?.trim() || null;

    // migration_142.sql: failures are counted per email AND address, so a
    // stranger's wrong passwords don't lock the real owner out
    const { data: attemptId, error: reserveError } = await supabaseAdmin
      .rpc("reserve_login_attempt", { p_email: email, p_ip: ip });

    // fail OPEN: if the attempt-throttling mechanism itself is broken
    // for any infra reason (a migration not yet applied, a transient
    // PostgREST schema-cache lag right after it was, ...), that must
    // never be the reason a legitimate login fails outright - skip the
    // attempt-counting for this one request rather than block someone
    // over a problem unrelated to their password.
    const throttleWorking = !reserveError;
    if (reserveError) console.error("reserve_login_attempt failed, skipping throttle for this request", reserveError);

    if (throttleWorking && !attemptId) {
      return jsonResponse({ error: "Çok fazla başarısız deneme yaptın. Lütfen 15 dakika sonra tekrar dene." }, 429);
    }

    // the actual password check - GoTrue's own token endpoint, the same
    // one the client's signInWithPassword would otherwise call directly
    //
    // When the password was never looked at (junk anon_key, a failed
    // security check, Supabase Auth busy or down) the attempt keeps
    // counting for the address, but not against the email: anyone could
    // otherwise lock a chosen person out with 60 junk requests, without
    // knowing or trying a single password.
    const passwordNotChecked = async () => {
      if (!throttleWorking || !attemptId) return;
      const { error } = await supabaseAdmin.from("login_attempts").update({ email: "not_checked" }).eq("id", attemptId);
      if (error) console.error("releasing the email of an unchecked attempt failed", error);
    };

    let tokenResp: Response;
    try {
      tokenResp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: {
          apikey: anonKey,
          "Content-Type": "application/json",
          // the person's own address, for Turnstile's check of the token
          ...(ip ? { "X-Forwarded-For": ip } : {}),
        },
        body: JSON.stringify(
          captchaToken
            ? { email, password, gotrue_meta_security: { captcha_token: captchaToken } }
            : { email, password },
        ),
      });
    } catch (err) {
      await passwordNotChecked();
      throw err;
    }

    const succeeded = tokenResp.ok;
    const tokenData = await tokenResp.json().catch(() => ({}));

    if (!succeeded) console.error("GoTrue token request failed", tokenResp.status, tokenData);

    // a missing or failed security check says nothing about the password:
    // it isn't counted against the email, and the person is told what it was
    if (!succeeded && tokenData?.error_code === "captcha_failed") {
      await passwordNotChecked();
      return jsonResponse({ error: "Güvenlik doğrulaması tamamlanamadı. Lütfen tekrar dene.", code: "captcha_failed" }, 400);
    }

    // Supabase Auth refusing the request itself (a bad key), too busy, or
    // down: also not a wrong password, and saying so sent people to reset
    // one that was right - and locked them out on the 7th try
    if (tokenResp.status === 401 || tokenResp.status === 429 || tokenResp.status >= 500) {
      await passwordNotChecked();
      return jsonResponse({ error: "Şu anda giriş yapılamıyor. Lütfen birazdan tekrar dene." }, 503);
    }

    if (throttleWorking && attemptId) {
      await supabaseAdmin.rpc("resolve_login_attempt", { p_id: attemptId, p_succeeded: succeeded });
    }

    if (!succeeded) {
      return jsonResponse({ error: "E-posta veya şifre hatalı." }, 400);
    }

    const signedInUserId = tokenData?.user?.id;
    if (ip && signedInUserId) {
      const { error: signInLogError } = await supabaseAdmin.from("sign_in_events").insert({
        user_id: signedInUserId,
        ip,
        user_agent: (req.headers.get("user-agent") || "").slice(0, 300) || null,
      });
      if (signInLogError) console.error("sign_in_events insert failed", signInLogError);
    }

    return jsonResponse({
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
    });

  } catch (err) {
    console.error(err);
    return jsonResponse({ error: "Beklenmeyen bir hata oluştu." }, 500);
  }
});
