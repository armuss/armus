import { createClient } from '@supabase/supabase-js';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Crypto from 'expo-crypto';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import { Platform } from 'react-native';

import { ARMUS_SUPABASE_ANON_KEY, ARMUS_SUPABASE_URL, supabase } from './supabase';

// Sign in / sign up with Apple or Google. Both end in a normal Supabase
// session on the app's client, so everything after (profile, the email
// gate, the tabs) works as for an email account. A first sign-in makes a
// student account through handle_new_user (migration_143 marks its email
// as verified - Apple and Google already checked it).

export type SocialResult = { ok: true } | { ok: false; cancelled: boolean };

const failed: SocialResult = { ok: false, cancelled: false };
const cancelled: SocialResult = { ok: false, cancelled: true };

// ---- Apple: the system sheet, iOS only (Expo Go included)

export async function appleSignInAvailable(): Promise<boolean> {
  if (Platform.OS !== 'ios') return false;
  try {
    return await AppleAuthentication.isAvailableAsync();
  } catch {
    return false;
  }
}

export async function signInWithApple(): Promise<SocialResult> {
  // Apple signs a hash of this nonce into its token; Supabase checks it
  // against the raw value, so a token can't be replayed from elsewhere
  const rawNonce = Crypto.randomUUID();
  const hashedNonce = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, rawNonce);

  let credential: AppleAuthentication.AppleAuthenticationCredential;
  try {
    credential = await AppleAuthentication.signInAsync({
      requestedScopes: [AppleAuthentication.AppleAuthenticationScope.FULL_NAME, AppleAuthentication.AppleAuthenticationScope.EMAIL],
      nonce: hashedNonce,
    });
  } catch (e: any) {
    return e?.code === 'ERR_REQUEST_CANCELED' ? cancelled : failed;
  }
  if (!credential.identityToken) return failed;

  const { data, error } = await supabase.auth.signInWithIdToken({
    provider: 'apple',
    token: credential.identityToken,
    nonce: rawNonce,
  });
  if (error || !data.user) return failed;

  // Apple hands over the name only on the very first sign-in, and it isn't
  // in the token - keep it on a new (still nameless) profile
  const name = [credential.fullName?.givenName, credential.fullName?.familyName]
    .map((part) => (part || '').trim())
    .filter(Boolean)
    .join(' ');
  if (name) {
    await supabase.from('profiles').update({ name }).eq('id', data.user.id).eq('name', '');
  }
  return { ok: true };
}

// ---- Google: Supabase's Google page in the in-app browser

// PKCE on a throwaway client: the browser hands back a one-time code, not
// the tokens themselves, and only this run of the app holds the secret
// that turns the code into a session. (On Android another app could also
// claim the armus:// link; a code alone is useless to it.) The main client
// stays as it is - its password-reset links go to the website.
function oauthClient() {
  return createClient(ARMUS_SUPABASE_URL, ARMUS_SUPABASE_ANON_KEY, {
    auth: {
      flowType: 'pkce',
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storageKey: 'armus-oauth',
    },
  });
}

function paramsOf(url: string): Record<string, string> {
  const out: Record<string, string> = {};
  const [beforeHash, hash] = url.split('#');
  const query = beforeHash.split('?')[1];
  for (const part of [query, hash]) {
    if (!part) continue;
    new URLSearchParams(part).forEach((value, key) => {
      out[key] = value;
    });
  }
  return out;
}

export async function signInWithGoogle(): Promise<SocialResult> {
  // armus://auth/callback in the app, exp://…/--/auth/callback in Expo Go;
  // both have to be in Supabase's list of redirect URLs
  const redirectTo = Linking.createURL('auth/callback');
  const client = oauthClient();

  const { data, error } = await client.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo, skipBrowserRedirect: true, queryParams: { prompt: 'select_account' } },
  });
  if (error || !data?.url) return failed;

  let result: WebBrowser.WebBrowserAuthSessionResult;
  try {
    result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
  } catch {
    return failed;
  }
  if (result.type !== 'success') return cancelled;

  const params = paramsOf(result.url);
  if (params.error) return params.error === 'access_denied' ? cancelled : failed;
  if (!params.code) return failed;

  const { data: exchanged, error: exchangeError } = await client.auth.exchangeCodeForSession(params.code);
  if (exchangeError || !exchanged.session) return failed;

  const { error: sessionError } = await supabase.auth.setSession({
    access_token: exchanged.session.access_token,
    refresh_token: exchanged.session.refresh_token,
  });
  return sessionError ? failed : { ok: true };
}
