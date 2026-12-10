import * as AppleAuthentication from 'expo-apple-authentication';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { tap } from '../lib/haptics';
import { useAuth } from '../lib/auth';
import { useT } from '../lib/i18n';
import { appleSignInAvailable, signInWithApple, signInWithGoogle, SocialResult } from '../lib/socialAuth';
import { colors, fonts } from '../lib/theme';

// Google's four-colour "G", as its sign-in button guidelines ask
function GoogleG({ size = 18 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 48 48">
      <Path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <Path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <Path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <Path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </Svg>
  );
}

/**
 * "Continue with Apple" (iOS only, Apple's own button) and "Continue with
 * Google". The same buttons sign up a new student or sign in an existing
 * account; onSignedIn runs once the session is in place.
 */
export default function SocialSignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const t = useT();
  const { refreshProfile } = useAuth();
  const [apple, setApple] = useState(false);
  const [busy, setBusy] = useState<'apple' | 'google' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    appleSignInAvailable().then((ok) => alive && setApple(ok));
    return () => {
      alive = false;
    };
  }, []);

  async function run(which: 'apple' | 'google', signIn: () => Promise<SocialResult>) {
    if (busy) return;
    tap();
    setError('');
    setBusy(which);
    const result = await signIn();
    setBusy(null);
    if (result.ok) {
      // the Apple name lands on the profile after it was first loaded
      await refreshProfile().catch(() => {});
      onSignedIn();
      return;
    }
    if (!result.cancelled) setError(t('Giriş yapılamadı. Lütfen tekrar dene.'));
  }

  return (
    <View style={styles.wrap}>
      {apple && (
        <View pointerEvents={busy ? 'none' : 'auto'} style={busy === 'apple' && styles.dim}>
          <AppleAuthentication.AppleAuthenticationButton
            buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
            buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.BLACK}
            cornerRadius={8}
            style={styles.apple}
            onPress={() => run('apple', signInWithApple)}
          />
        </View>
      )}

      <Pressable
        onPress={() => run('google', signInWithGoogle)}
        disabled={!!busy}
        accessibilityRole="button"
        accessibilityLabel={t('Google ile devam et')}
        style={({ pressed }) => [styles.google, pressed && styles.pressed, busy === 'apple' && styles.dim]}
      >
        {busy === 'google' ? (
          <ActivityIndicator color={colors.ink} />
        ) : (
          <>
            <GoogleG />
            <Text style={styles.googleText}>{t('Google ile devam et')}</Text>
          </>
        )}
      </Pressable>

      {!!error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  apple: { height: 56, width: '100%' },
  google: {
    height: 56,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#d6d6da',
    backgroundColor: '#ffffff',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  googleText: { fontFamily: fonts.bodyBold, fontSize: 15.5, color: colors.ink },
  pressed: { opacity: 0.8 },
  dim: { opacity: 0.6 },
  error: { fontFamily: fonts.bodyMedium, fontSize: 13, lineHeight: 18, color: colors.red, textAlign: 'center' },
});
