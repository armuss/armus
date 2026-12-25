import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ScrollBand, useBandFit } from '../components/Band';
import Button from '../components/Button';
import Logo from '../components/Logo';
import { useAuth } from '../lib/auth';
import { useT } from '../lib/i18n';
import { updateOwnProfile } from '../lib/profile';
import { colors, fonts, radius } from '../lib/theme';

// the rule of the sign-up form and Profili düzenle: name and surname
const NAME_PATTERN = /^\p{L}+(?:['-]\p{L}+)*(?:\s+\p{L}+(?:['-]\p{L}+)*)+$/u;

/**
 * Asked once, when an account made with Apple or Google came without a name
 * (Apple hands it over only on the very first try). The name is what a
 * teacher sees on a booked lesson.
 */
export default function YourName() {
  const t = useT();
  const [bandH, bandLayout] = useBandFit(170);
  const { profile, refreshProfile, signOut } = useAuth();
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // it may have been saved a moment after the profile was read
  useEffect(() => {
    refreshProfile().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (profile?.name?.trim()) router.replace('/(tabs)');
  }, [profile?.name]);

  async function save() {
    const value = name.trim().replace(/\s+/g, ' ');
    if (saving) return;
    if (!NAME_PATTERN.test(value)) {
      setError(t('Lütfen adını ve soyadını yaz (tek bir kelime yeterli değil).'));
      return;
    }
    setError('');
    setSaving(true);
    const ok = await updateOwnProfile({ name: value }).catch(() => false);
    if (ok) await refreshProfile().catch(() => {});
    setSaving(false);
    if (!ok) setError(t('Kaydedilemedi. Tekrar dene.'));
  }

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView style={styles.list} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <ScrollBand height={bandH} inset={28} fade={80} />
          <View style={styles.brand} onLayout={bandLayout}>
            <Logo size={28} light />
            <Text style={styles.eyebrow}>{t('SON ADIM')}</Text>
            <Text style={styles.title}>{t('Adın ne?')}</Text>
            <Text style={styles.note}>{t('Öğretmenin derslerinde bu adı görür.')}</Text>
          </View>

          <Text style={styles.label}>{t('Ad Soyad')}</Text>
          <TextInput
            value={name}
            onChangeText={setName}
            autoCapitalize="words"
            autoComplete="name"
            textContentType="name"
            maxLength={80}
            returnKeyType="done"
            onSubmitEditing={save}
            style={styles.input}
          />
          {!!error && <Text style={styles.error}>{error}</Text>}
          <View style={{ marginTop: 20 }}>
            <Button label={t('Devam et')} onPress={save} loading={saving} disabled={!name.trim()} />
          </View>

          <Pressable
            onPress={async () => {
              await signOut();
              router.replace('/(auth)/login');
            }}
            style={styles.signOut}
            hitSlop={8}
          >
            <Text style={styles.signOutText}>{t('Farklı bir hesapla giriş yap')}</Text>
          </Pressable>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.header },
  list: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: 28, paddingTop: 24, paddingBottom: 40 },
  brand: { alignItems: 'center', marginBottom: 40 },
  eyebrow: { fontFamily: fonts.bodyExtraBold, fontSize: 11, letterSpacing: 1.2, color: colors.muted, marginTop: 22 },
  title: { fontFamily: fonts.display, fontSize: 26, color: colors.ink, marginTop: 6, letterSpacing: -0.5, textAlign: 'center' },
  note: { fontFamily: fonts.body, fontSize: 14, lineHeight: 20, color: colors.muted, marginTop: 8, textAlign: 'center' },
  label: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.ink, marginBottom: 8 },
  input: {
    height: 56,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    paddingHorizontal: 16,
    fontFamily: fonts.bodySemibold,
    fontSize: 16,
    color: colors.ink,
  },
  error: { fontFamily: fonts.bodyMedium, fontSize: 13, lineHeight: 18, color: colors.error, marginTop: 12 },
  signOut: { alignSelf: 'center', marginTop: 26 },
  signOutText: { fontFamily: fonts.bodySemibold, fontSize: 13.5, color: colors.muted, textDecorationLine: 'underline' },
});
