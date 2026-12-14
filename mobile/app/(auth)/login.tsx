import { Link, router, useLocalSearchParams } from 'expo-router';
import { useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ScrollBand, useBandFit } from '../../components/Band';
import Button from '../../components/Button';
import Captcha, { type CaptchaHandle } from '../../components/Captcha';
import Logo from '../../components/Logo';
import SocialSignIn from '../../components/SocialSignIn';
import { signInThrottled } from '../../lib/signin';
import { supabase } from '../../lib/supabase';
import { colors, fonts, radius } from '../../lib/theme';
import { useT } from '../../lib/i18n';

export default function Login() {
  const t = useT();
  // the red band reaches past the header however tall it grows
  const [bandH, bandLayout] = useBandFit(150);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [resetMessage, setResetMessage] = useState('');
  const [resetting, setResetting] = useState(false);
  const captcha = useRef<CaptchaHandle>(null);
  const { next } = useLocalSearchParams<{ next?: string }>();
  // a screen of this app only ("/teacher/..."), never "//host" or a web address
  const nextPath = typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : null;

  // Same as the site's "Şifremi unuttum" (auth.js armusRequestPasswordReset):
  // the email's link opens armus.com.tr/sifre-sifirla, where the new
  // password is set - then the student signs in here with it.
  async function handleForgotPassword() {
    setError('');
    setResetMessage('');
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setError(t("Şifreni sıfırlamak için önce e-posta adresini yaz."));
      return;
    }
    setResetting(true);
    const captchaToken = (await captcha.current?.token()) ?? null;
    const { error: resetError } = await supabase.auth.resetPasswordForEmail(trimmed, {
      redirectTo: 'https://armus.com.tr/sifre-sifirla',
      ...(captchaToken ? { captchaToken } : {}),
    });
    captcha.current?.reset();
    setResetting(false);
    if (resetError && /captcha/i.test(resetError.message)) {
      setError(t("Güvenlik doğrulaması tamamlanamadı. Lütfen tekrar dene."));
      return;
    }
    if (resetError) {
      setError(t("Sıfırlama e-postası gönderilemedi. Lütfen biraz sonra tekrar dene."));
      return;
    }
    setResetMessage(t("Şifre sıfırlama bağlantısını e-postana gönderdik. Bağlantıdan yeni şifreni belirleyip buradan giriş yapabilirsin."));
  }

  async function handleLogin() {
    setError('');
    if (!email || !password) {
      setError(t("E-posta ve şifreni gir."));
      return;
    }
    setLoading(true);
    // through login-with-throttle like the website - a few wrong
    // passwords, then a 15-minute wait
    const captchaToken = (await captcha.current?.token()) ?? null;
    const { error: signInError } = await signInThrottled(email, password, captchaToken);
    captcha.current?.reset();
    setLoading(false);
    if (signInError) {
      setError(signInError);
      return;
    }
    afterSignIn();
  }

  // sent here from a screen (a teacher's page, as a guest): back to it,
  // like the website's login?next= - the email-code gate still applies
  // there. Otherwise the tabs.
  function afterSignIn() {
    if (nextPath) router.dismissTo(nextPath as any);
    else router.replace('/(tabs)');
  }

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView style={styles.list} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          {/* the logo and the greeting on the red band; the form below it */}
          <ScrollBand height={bandH} inset={28} fade={80} />
          <View style={styles.brandBlock} onLayout={bandLayout}>
            <Logo size={32} light />
            <Text style={styles.title}>{t("Tekrar hoş geldin")}</Text>
            <Text style={styles.subtitle}>{t("Öğretmeninle devam etmek için giriş yap.")}</Text>
          </View>

          <View style={styles.field}>
            <Text style={styles.label}>{t("E-posta")}</Text>
            <TextInput
              value={email}
              onChangeText={setEmail}
              placeholder={t("ornek@eposta.com")}
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoComplete="email"
              keyboardType="email-address"
              style={styles.input}
            />
          </View>

          <View style={styles.field}>
            <Text style={styles.label}>{t("Şifre")}</Text>
            <TextInput
              value={password}
              onChangeText={setPassword}
              placeholder={t("Şifren")}
              placeholderTextColor={colors.faint}
              secureTextEntry
              autoComplete="current-password"
              style={styles.input}
            />
          </View>

          <Pressable onPress={handleForgotPassword} disabled={resetting} hitSlop={8} style={styles.forgotRow}>
            <Text style={styles.forgotText}>{resetting ? t("Gönderiliyor…") : t("Şifremi unuttum")}</Text>
          </Pressable>

          {!!error && <Text style={styles.error}>{error}</Text>}
          {!!resetMessage && <Text style={styles.resetMessage}>{resetMessage}</Text>}

          <Captcha ref={captcha} />
          <View style={{ marginTop: 8 }}>
            <Button label={t("Giriş Yap")} onPress={handleLogin} loading={loading} />
          </View>

          <View style={styles.orRow}>
            <View style={styles.orLine} />
            <Text style={styles.orText}>{t("ya da")}</Text>
            <View style={styles.orLine} />
          </View>
          <SocialSignIn onSignedIn={afterSignIn} />

          <Text style={styles.switchRow}>
            {t("Hesabın yok mu?")}{' '}
            <Link href="/(auth)/signup-options" style={styles.switchLink}>
              {t("Kayıt ol")}</Link>
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  orRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 22, marginBottom: 18 },
  orLine: { flex: 1, height: 1, backgroundColor: colors.border },
  orText: { fontFamily: fonts.bodyMedium, fontSize: 13, color: colors.muted },
  forgotRow: {
    alignSelf: 'flex-end',
    marginTop: -6,
    marginBottom: 12,
  },
  forgotText: {
    fontFamily: fonts.bodySemibold,
    fontSize: 13,
    color: colors.goldText,
  },
  resetMessage: {
    fontFamily: fonts.bodyMedium,
    fontSize: 13,
    lineHeight: 19,
    color: colors.success,
    marginBottom: 12,
  },
  // the status bar area is white; the scroll view paints the ground and carries the band
  screen: {
    flex: 1,
    backgroundColor: colors.header,
  },
  list: { flex: 1, backgroundColor: colors.bg },
  content: {
    paddingHorizontal: 28,
    paddingTop: 24,
    paddingBottom: 40,
  },
  brandBlock: {
    alignItems: 'center',
    marginBottom: 8,
  },
  title: {
    fontFamily: fonts.display,
    fontSize: 28,
    color: colors.ink,
    marginTop: 24,
    letterSpacing: -0.5,
    textAlign: 'center',
  },
  subtitle: {
    fontFamily: fonts.body,
    fontSize: 14.5,
    color: colors.muted,
    marginTop: 8,
    marginBottom: 64,
    textAlign: 'center',
  },
  field: {
    marginBottom: 18,
  },
  label: {
    fontFamily: fonts.bodySemibold,
    fontSize: 13,
    color: colors.ink,
    marginBottom: 8,
  },
  input: {
    height: 52,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    paddingHorizontal: 16,
    fontFamily: fonts.body,
    fontSize: 15,
    color: colors.ink,
    backgroundColor: colors.panel,
  },
  error: {
    fontFamily: fonts.bodyMedium,
    fontSize: 13,
    color: colors.error,
    marginBottom: 14,
  },
  switchRow: {
    fontFamily: fonts.body,
    fontSize: 14,
    color: colors.muted,
    textAlign: 'center',
    marginTop: 24,
  },
  switchLink: {
    fontFamily: fonts.bodyBold,
    color: colors.goldText,
  },
});
