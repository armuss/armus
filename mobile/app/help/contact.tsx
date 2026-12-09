import Ionicons from '@expo/vector-icons/Ionicons';
import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useLightStatusBar } from '../../components/Band';
import { useAuth } from '../../lib/auth';
import { CONTACT_TOPICS, SUPPORT_EMAIL, SUPPORT_HOURS, faqEntries, pick, sendSupportMessage, suggestFaq } from '../../lib/help';
import { HELP_FAQ } from '../../lib/helpContent';
import { useLang, useT } from '../../lib/i18n';
import { colors, fonts } from '../../lib/theme';

/**
 * Bize ulaş (design 2): writing to support, as a conversation. ARMUS
 * Destek asks what it's about (quick replies), then what happened; while
 * the message is typed, the questions that may already answer it are
 * offered above the box. Sending goes to the website's contact form
 * (send-contact-email), with the name and email from the account; the
 * answer comes by email.
 */

const PETROL = colors.petrol;
const INK = '#141416';
const MIN_LENGTH = 10;

type Bubble = { from: 'bot' | 'me'; text: string; title?: string; error?: boolean };

export default function Contact() {
  const t = useT();
  const { lang } = useLang();
  const { profile } = useAuth();
  const insets = useSafeAreaInsets();
  useLightStatusBar();
  const entries = useMemo(() => faqEntries(HELP_FAQ), []);
  const isTeacher = profile?.role === 'teacher';
  const topics = CONTACT_TOPICS.filter((x) => !x.teacherOnly || isTeacher);
  const email = profile?.email || '';
  const firstName = (profile?.name || '').trim().split(/\s+/)[0];

  const greeting: Bubble = {
    from: 'bot',
    text: firstName
      ? t('Merhaba {0}! Ne konuda yazıyorsun? Cevabımız {1} adresine e-postayla gelir.', firstName, email)
      : t('Merhaba! Ne konuda yazıyorsun? Cevabımız {0} adresine e-postayla gelir.', email),
  };
  const [bubbles, setBubbles] = useState<Bubble[]>([greeting]);
  const [topic, setTopic] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const listRef = useRef<ScrollViewInstance>(null);

  const suggestions = useMemo(
    () => (topic && !sent ? suggestFaq(entries, message, lang) : []),
    [entries, message, lang, topic, sent]
  );
  const canSend = !!topic && message.trim().length >= MIN_LENGTH && !sending;
  const add = (...b: Bubble[]) => setBubbles((list) => [...list, ...b]);

  function pickTopic(key: string, label: string) {
    setTopic(key);
    add({ from: 'me', text: t(label) }, { from: 'bot', text: t('Anladım. Ne olduğunu kısaca yazar mısın? Ders tarihini ve öğretmenin adını yazarsan daha hızlı yardım edebiliriz.') });
  }

  async function send() {
    if (!canSend || !profile) return;
    const label = topics.find((x) => x.key === topic)?.label || topic!;
    const text = message.trim();
    setSending(true);
    const result = await sendSupportMessage(profile.name || '', email, label, text);
    setSending(false);
    if (result.ok) {
      setSent(true);
      setMessage('');
      add({ from: 'me', text }, { from: 'bot', text: t('Mesajın alındı, teşekkürler! En kısa sürede {0} adresine dönüş yapacağız.', email) });
    } else {
      // the text stays in the box, to send again
      add({ from: 'bot', error: true, text: result.reason || t('Mesajın gönderilemedi. Lütfen tekrar dene.') });
    }
  }

  function startOver() {
    setSent(false);
    setTopic(null);
    setBubbles([greeting]);
  }

  async function copyEmail() {
    await Clipboard.setStringAsync(SUPPORT_EMAIL).catch(() => {});
    add({ from: 'bot', text: t('{0} kopyalandı. İstersen kendi e-posta uygulamandan da yazabilirsin.', SUPPORT_EMAIL) });
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.head, { paddingTop: insets.top + 4 }]}>
        <Pressable onPress={() => router.back()} style={styles.roundBtn} hitSlop={6} accessibilityRole="button" accessibilityLabel={t('Geri')}>
          <Ionicons name="chevron-back" size={21} color="#fff" />
        </Pressable>
        <View style={styles.avatar}>
          <Text style={styles.avatarText}>AR</Text>
        </View>
        <View style={styles.who}>
          <Text style={styles.whoName} accessibilityRole="header">
            {t('ARMUS Destek')}
          </Text>
          <Text style={styles.whoSub} numberOfLines={1}>
            {t(SUPPORT_HOURS)} · {t('e-postayla yanıtlar')}
          </Text>
        </View>
        <Pressable onPress={copyEmail} style={styles.roundBtn} hitSlop={6} accessibilityRole="button" accessibilityLabel={t('E-posta adresini kopyala')}>
          <Ionicons name="mail-outline" size={19} color="#fff" />
        </Pressable>
      </View>

      <KeyboardAvoidingView behavior="padding" style={styles.fill}>
        <ScrollView
          ref={listRef}
          style={styles.fill}
          contentContainerStyle={styles.thread}
          onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: true })}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {bubbles.map((b, i) => (
            <View key={i} style={[styles.bubble, b.from === 'me' ? styles.mine : styles.theirs, b.title ? styles.faqBubble : null, b.error && styles.errBubble]}>
              {!!b.title && <Text style={styles.faqTitle}>{b.title}</Text>}
              <Text style={[styles.bubbleText, b.from === 'me' && styles.mineText, b.error && styles.errText]}>{b.text}</Text>
            </View>
          ))}
          {!topic && !sent && (
            <View style={styles.quick}>
              {topics.map((x) => (
                <Pressable key={x.key} onPress={() => pickTopic(x.key, x.label)} style={({ pressed }) => [styles.quickBtn, pressed && styles.pressed]} accessibilityRole="button">
                  <Text style={styles.quickText}>{t(x.label)}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {sent && (
            <View style={styles.quick}>
              <Pressable onPress={startOver} style={({ pressed }) => [styles.quickBtn, pressed && styles.pressed]} accessibilityRole="button">
                <Text style={styles.quickText}>{t('Yeni mesaj yaz')}</Text>
              </Pressable>
              <Pressable onPress={() => router.back()} style={({ pressed }) => [styles.quickBtn, styles.quickSoft, pressed && styles.pressed]} accessibilityRole="button">
                <Text style={[styles.quickText, styles.quickSoftText]}>{t('Kapat')}</Text>
              </Pressable>
            </View>
          )}
        </ScrollView>

        {!sent && (
          <View style={[styles.bottom, { paddingBottom: Math.max(insets.bottom, 12) }]}>
            {suggestions.length > 0 && (
              <View style={styles.suggest}>
                <Text style={styles.suggestLabel}>{t('BUNLAR YARDIMCI OLABİLİR')}</Text>
                {suggestions.map((e) => (
                  <Pressable
                    key={e.id}
                    onPress={() => add({ from: 'bot', title: pick(e.q, lang), text: pick(e.a, lang) })}
                    style={styles.suggestRow}
                    accessibilityRole="button"
                  >
                    <Ionicons name="help-circle-outline" size={16} color={PETROL} />
                    <Text style={styles.suggestText} numberOfLines={1}>
                      {pick(e.q, lang)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}
            <View style={styles.composer}>
              <TextInput
                value={message}
                onChangeText={setMessage}
                editable={!!topic && !sending}
                multiline
                placeholder={topic ? t('Ne olduğunu kısaca yaz…') : t('Önce bir konu seç')}
                placeholderTextColor={colors.faint}
                style={styles.input}
                accessibilityLabel={t('Mesajın')}
              />
              <Pressable
                onPress={send}
                disabled={!canSend}
                style={[styles.sendBtn, !canSend && styles.sendOff]}
                accessibilityRole="button"
                accessibilityLabel={t('Gönder')}
                accessibilityState={{ disabled: !canSend, busy: sending }}
              >
                {sending ? <ActivityIndicator color="#fff" size="small" /> : <Ionicons name="paper-plane" size={18} color="#fff" />}
              </Pressable>
            </View>
          </View>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  fill: { flex: 1 },
  head: {
    backgroundColor: PETROL,
    borderBottomLeftRadius: 10,
    borderBottomRightRadius: 10,
    paddingHorizontal: 14,
    paddingBottom: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  roundBtn: { width: 40, height: 40, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.16)', alignItems: 'center', justifyContent: 'center' },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#f3f0e8', alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: fonts.display, fontSize: 12, color: PETROL },
  who: { flex: 1, minWidth: 0 },
  whoName: { fontFamily: fonts.tight, fontSize: 16.5, color: '#fff' },
  whoSub: { fontFamily: fonts.bodySemibold, fontSize: 12, color: 'rgba(255,255,255,0.82)' },
  thread: { paddingHorizontal: 14, paddingTop: 16, paddingBottom: 10, gap: 8 },
  bubble: { maxWidth: '84%', paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8 },
  theirs: { alignSelf: 'flex-start', backgroundColor: '#fff', borderWidth: 1, borderColor: '#ececee', borderBottomLeftRadius: 4 },
  mine: { alignSelf: 'flex-end', backgroundColor: colors.red, borderBottomRightRadius: 4 },
  faqBubble: { backgroundColor: '#f2f8f7', borderColor: '#cfe2df' },
  errBubble: { backgroundColor: '#fbeceb', borderColor: '#f1c9c6' },
  bubbleText: { fontFamily: fonts.body, fontSize: 14.5, lineHeight: 21, color: INK },
  mineText: { color: '#fff' },
  errText: { color: colors.error },
  faqTitle: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: PETROL, marginBottom: 3 },
  quick: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 },
  quickBtn: { height: 38, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1.5, borderColor: PETROL, backgroundColor: '#fff', justifyContent: 'center' },
  quickSoft: { borderColor: colors.border },
  quickText: { fontFamily: fonts.bodyBold, fontSize: 14, color: PETROL },
  quickSoftText: { color: colors.muted },
  pressed: { opacity: 0.8 },
  bottom: { backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#ececee' },
  suggest: { paddingHorizontal: 14, paddingTop: 8 },
  suggestLabel: { fontFamily: fonts.bodyExtraBold, fontSize: 11, letterSpacing: 0.5, color: colors.faint, marginBottom: 2 },
  suggestRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: '#f4f4f6' },
  suggestText: { flex: 1, fontFamily: fonts.bodySemibold, fontSize: 13.5, color: PETROL },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingHorizontal: 12, paddingTop: 10 },
  input: {
    flex: 1,
    minHeight: 46,
    maxHeight: 120,
    borderRadius: 10,
    backgroundColor: '#f4f4f6',
    paddingHorizontal: 16,
    paddingTop: 13,
    paddingBottom: 13,
    fontFamily: fonts.body,
    fontSize: 15,
    color: INK,
  },
  sendBtn: { width: 46, height: 46, borderRadius: 10, backgroundColor: PETROL, alignItems: 'center', justifyContent: 'center' },
  sendOff: { backgroundColor: '#c9d9d7' },
});
