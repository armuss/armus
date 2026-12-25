const ARMUS_SUPABASE_URL = "https://rwdxubadjbwdsmrmgmkr.supabase.co";
const ARMUS_SUPABASE_ANON_KEY = "sb_publishable_JpGfg8-vY2dJf-2XOa3Law_o4Uzegci";

// Only the password-reset link signs somebody in through the address
// (sifre-sifirla). On every other page a session in the address is ignored:
// a link to any ARMUS page could sign the visitor in to somebody else's
// account without a word.
const ARMUS_RESET_PAGE = /\/sifre-sifirla(\.html)?\/?$/;

// a reset link that lands somewhere else (Supabase falls back to the home
// page when its Redirect URLs miss the reset page) goes on to that page
(function () {
  const params = new URLSearchParams(window.location.hash.slice(1));
  if (ARMUS_RESET_PAGE.test(window.location.pathname)) return;
  if (params.get("type") === "recovery" || params.get("error_code") === "otp_expired") {
    window.location.replace("/sifre-sifirla" + window.location.hash);
  }
})();

const armusSupabase = supabase.createClient(ARMUS_SUPABASE_URL, ARMUS_SUPABASE_ANON_KEY, {
  auth: {
    detectSessionInUrl: (url, params) =>
      ARMUS_RESET_PAGE.test(url.pathname) && !!(params.type === "recovery" || params.error || params.error_code),
  },
});
