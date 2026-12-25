import { invokeEdge } from './edge';
import { ARMUS_SUPABASE_ANON_KEY, supabase } from './supabase';
import { tr } from './i18n';

// Signs in through the login-with-throttle Edge Function, exactly like the
// website (auth.js armusSignIn) - never with signInWithPassword directly,
// which has no limit on how many passwords can be tried against one email
// (the function allows a handful, then "15 dakika sonra tekrar dene").
// It also records the sign-in for the account's security log.
// captchaToken: the security check's token (components/Captcha), or null while it's off
export async function signInThrottled(email: string, password: string, captchaToken: string | null = null): Promise<{ error: string | null }> {
  const res = await invokeEdge<{ access_token?: string; refresh_token?: string }>('login-with-throttle', {
    email: email.trim(),
    password,
    anon_key: ARMUS_SUPABASE_ANON_KEY,
    ...(captchaToken ? { captcha_token: captchaToken } : {}),
  });
  if (!res.ok || !res.data?.access_token || !res.data?.refresh_token) {
    const message = (!res.ok && res.error) || '';
    // the function's own words for a failed security check, in the app's language
    if (message.includes('Güvenlik doğrulaması')) return { error: tr("Güvenlik doğrulaması tamamlanamadı. Lütfen tekrar dene.") };
    // no answer at all: people reset a password that was right
    if (!res.ok && !res.body) return { error: tr("Bağlantı kurulamadı. Lütfen tekrar dene.") };
    return { error: message || tr("E-posta veya şifre hatalı.") };
  }
  const { error } = await supabase.auth.setSession({ access_token: res.data.access_token, refresh_token: res.data.refresh_token });
  return { error: error ? tr("Giriş yapılamadı. Lütfen tekrar dene.") : null };
}
