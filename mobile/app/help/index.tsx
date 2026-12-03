import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { Animated, Easing, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useLightStatusBar } from '../../components/Band';
import { motionReduced } from '../../components/SlotPicker';
import { useAuth } from '../../lib/auth';
import { POPULAR, STUDENT_TOPICS, TEACHER_TOPICS, faqEntries, isFor, pick, searchFaq, type FaqEntry } from '../../lib/help';
import { HELP_FAQ } from '../../lib/helpContent';
import { useLang, useT } from '../../lib/i18n';
import { colors, fonts } from '../../lib/theme';

/**
 * Yardım merkezi (design 2): the website's questions (sss.html) in the
 * app. Petrol header with one big search; under it the topics for this
 * person (a student's or a teacher's), the most asked questions, and a
 * way to write to support. An answer rises from the bottom, with a button
 * to the app screen it talks about and "İşine yaradı mı?".
 */

const NATIVE = Platform.OS !== 'web';
const PETROL = colors.petrol;
const INK = '#141416';
type IconName = ComponentProps<typeof Ionicons>['name'];

export default function HelpCenter() {
  const t = useT();
  const { lang } = useLang();
  const { profile } = useAuth();
  const insets = useSafeAreaInsets();
  useLightStatusBar();
  const role: 'student' | 'teacher' = profile?.role === 'teacher' ? 'teacher' : 'student';
  const entries = useMemo(() => faqEntries(HELP_FAQ), []);
  // this person's questions: their own group's and the ones for everyone
  const mine = useMemo(() => entries.filter((e) => isFor(e, role)), [entries, role]);
  const topics = role === 'teacher' ? TEACHER_TOPICS : STUDENT_TOPICS;
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState<string | null>(null);
  const [open, setOpen] = useState<FaqEntry | null>(null);

  // a search looks through every question, this person's own first
  const results = useMemo(() => {
    const found = searchFaq(entries, query, lang);
    return [...found.filter((e) => isFor(e, role)), ...found.filter((e) => !isFor(e, role))];
  }, [entries, query, lang, role]);
  const firstName = (profile?.name || '').trim().split(/\s+/)[0];

  return (
    <View style={styles.screen}>
      <View style={[styles.head, { paddingTop: insets.top + 4 }]}>
        <View style={styles.nav}>
          <Pressable onPress={() => router.back()} style={styles.roundBtn} hitSlop={6} accessibilityRole="button" accessibilityLabel={t('Geri')}>
            <Ionicons name="chevron-back" size={21} color="#fff" />
          </Pressable>
          <Text style={styles.navText}>{t('Yardım merkezi')}</Text>
        </View>
        <Text style={styles.title} accessibilityRole="header">
          {firstName ? t('Nasıl yardımcı olabiliriz, {0}?', firstName) : t('Nasıl yardımcı olabiliriz?')}
        </Text>
        <View style={styles.search}>
          <Ionicons name="search" size={19} color={PETROL} />
          <TextInput
            value={query}
            onChangeText={(v) => {
              setQuery(v);
              setTopic(null);
            }}
            placeholder={t('Bir şey sor… (örn. paket iade)')}
            placeholderTextColor={colors.faint}
            style={styles.searchInput}
            returnKeyType="search"
            autoCorrect={false}
            accessibilityLabel={t('Sorularda ara')}
          />
          {!!query && (
            <Pressable onPress={() => setQuery('')} hitSlop={10} accessibilityLabel={t('Aramayı temizle')}>
              <Ionicons name="close-circle" size={18} color={colors.faint} />
            </Pressable>
          )}
        </View>
      </View>

      <ScrollView
        style={styles.body}
        contentContainerStyle={[styles.bodyIn, { paddingBottom: insets.bottom + 24 }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
      >
        {query.trim() ? (
          <>
            <Text style={styles.sec}>{t('{0} SONUÇ', results.length)}</Text>
            {results.length ? (
              <QuestionList entries={results} lang={lang} role={role} onOpen={setOpen} showGroup />
            ) : (
              <NoAnswer text={t('Bununla ilgili bir soru bulamadık.')} />
            )}
          </>
        ) : topic ? (
          <>
            <Pressable onPress={() => setTopic(null)} style={styles.backChip} accessibilityRole="button">
              <Ionicons name="chevron-back" size={15} color={PETROL} />
              <Text style={styles.backChipText}>{t('Tüm konular')}</Text>
            </Pressable>
            <Text style={styles.sec}>{t(topics.find((x) => x.key === topic)!.label).toLocaleUpperCase(lang === 'en' ? 'en-US' : 'tr-TR')}</Text>
            <QuestionList entries={mine.filter((e) => e.topic === topic)} lang={lang} role={role} onOpen={setOpen} />
            <NoAnswer text={t('Aradığını bulamadın mı?')} />
          </>
        ) : (
          <>
            <Text style={styles.sec}>{t('KONULAR')}</Text>
            <View style={styles.tiles}>
              {topics.map((tp) => (
                <Pressable key={tp.key} onPress={() => setTopic(tp.key)} style={({ pressed }) => [styles.tile, pressed && styles.pressed]} accessibilityRole="button">
                  <View style={styles.tileIcon}>
                    <Ionicons name={tp.icon as IconName} size={18} color={PETROL} />
                  </View>
                  <View>
                    <Text style={styles.tileTitle} maxFontSizeMultiplier={1.3}>
                      {t(tp.label)}
                    </Text>
                    <Text style={styles.tileSub}>{t('{0} soru', mine.filter((e) => e.topic === tp.key).length)}</Text>
                  </View>
                </Pressable>
              ))}
            </View>
            <Text style={styles.sec}>{t('EN ÇOK SORULANLAR')}</Text>
            <QuestionList
              entries={POPULAR[role].map((k) => mine.find((e) => e.key === k)).filter((e): e is FaqEntry => !!e)}
              lang={lang}
              role={role}
              onOpen={setOpen}
            />
            <NoAnswer text={t('Aradığını bulamadın mı?')} />
          </>
        )}
      </ScrollView>

      <AnswerSheet entry={open} lang={lang} onClose={() => setOpen(null)} />
    </View>
  );
}

function QuestionList({
  entries,
  lang,
  role,
  onOpen,
  showGroup,
}: {
  entries: FaqEntry[];
  lang: 'tr' | 'en';
  role: 'student' | 'teacher';
  onOpen: (e: FaqEntry) => void;
  showGroup?: boolean;
}) {
  const t = useT();
  return (
    <View style={styles.list}>
      {entries.map((e, i) => (
        <Pressable
          key={e.id}
          onPress={() => onOpen(e)}
          style={({ pressed }) => [styles.row, i > 0 && styles.rowLine, pressed && styles.rowPressed]}
          accessibilityRole="button"
        >
          <View style={styles.rowText}>
            {showGroup && !isFor(e, role) && <Text style={styles.rowGroup}>{e.group === 'teacher' ? t('Öğretmenler için') : t('Öğrenciler için')}</Text>}
            <Text style={styles.rowQ}>{pick(e.q, lang)}</Text>
          </View>
          <Ionicons name="chevron-forward" size={16} color="#c7c7cc" />
        </Pressable>
      ))}
    </View>
  );
}

function NoAnswer({ text }: { text: string }) {
  const t = useT();
  return (
    <View style={styles.noAnswer}>
      <Text style={styles.noAnswerText}>{text}</Text>
      <Pressable onPress={() => router.push('/help/contact')} hitSlop={8} accessibilityRole="button">
        <Text style={styles.noAnswerLink}>{t('Destek ekibine yaz')}</Text>
      </Pressable>
    </View>
  );
}

/** The answer, rising from the bottom over a shade. */
function AnswerSheet({ entry, lang, onClose }: { entry: FaqEntry | null; lang: 'tr' | 'en'; onClose: () => void }) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const rise = useRef(new Animated.Value(0)).current;
  const [shown, setShown] = useState<FaqEntry | null>(null);
  const [vote, setVote] = useState<'y' | 'n' | null>(null);

  useEffect(() => {
    if (!entry) return;
    setShown(entry);
    setVote(null);
    if (motionReduced()) rise.setValue(1);
    else {
      rise.setValue(0);
      Animated.timing(rise, { toValue: 1, duration: 320, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start();
    }
  }, [entry, rise]);

  function close(then?: () => void) {
    const done = () => {
      setShown(null);
      onClose();
      then?.();
    };
    if (motionReduced()) return done();
    Animated.timing(rise, { toValue: 0, duration: 220, easing: Easing.in(Easing.quad), useNativeDriver: NATIVE }).start(done);
  }

  if (!shown) return null;
  const action = shown.action;
  return (
    <Modal visible transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => close()}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.shade, { opacity: rise }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={() => close()} accessibilityRole="button" accessibilityLabel={t('Kapat')} />
      </Animated.View>
      <Animated.View
        style={[
          styles.sheet,
          { maxHeight: height * 0.82, paddingBottom: insets.bottom + 18 },
          { transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [height * 0.6, 0] }) }] },
        ]}
      >
        <View style={styles.grab} />
        <ScrollView contentContainerStyle={styles.sheetIn} showsVerticalScrollIndicator={false}>
          <Text style={styles.sheetGroup}>{shown.group === 'teacher' ? t('ÖĞRETMENLER İÇİN') : shown.group === 'general' ? t('HERKES İÇİN') : t('ÖĞRENCİLER İÇİN')}</Text>
          <Text style={styles.sheetQ} accessibilityRole="header">
            {pick(shown.q, lang)}
          </Text>
          <Text style={styles.sheetA}>{pick(shown.a, lang)}</Text>
          {action && (
            <Pressable
              onPress={() => close(() => router.push(action.href as any))}
              style={({ pressed }) => [styles.actBtn, pressed && styles.pressed]}
              accessibilityRole="button"
            >
              <Text style={styles.actText}>{t('{0} sayfasını aç', t(action.label))}</Text>
              <Ionicons name="arrow-forward" size={15} color="#fff" />
            </Pressable>
          )}
          <View style={styles.vote}>
            <Text style={styles.voteText}>{t('İşine yaradı mı?')}</Text>
            {(['y', 'n'] as const).map((v) => (
              <Pressable
                key={v}
                onPress={() => setVote(v)}
                style={[styles.voteBtn, vote === v && styles.voteOn]}
                accessibilityRole="button"
                accessibilityState={{ selected: vote === v }}
              >
                <Text style={[styles.voteBtnText, vote === v && styles.voteOnText]}>{v === 'y' ? t('Evet') : t('Hayır')}</Text>
              </Pressable>
            ))}
          </View>
          {vote === 'y' && <Text style={styles.thanks}>{t('Teşekkürler!')}</Text>}
          {vote === 'n' && (
            <Pressable onPress={() => close(() => router.push('/help/contact'))} accessibilityRole="button">
              <Text style={styles.thanks}>
                {t('Üzgünüz.')} <Text style={styles.noAnswerLink}>{t('Destek ekibine yaz')}</Text>
                {t(', birlikte bakalım.')}
              </Text>
            </Pressable>
          )}
        </ScrollView>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  head: { backgroundColor: PETROL, borderBottomLeftRadius: 28, borderBottomRightRadius: 28, paddingBottom: 18 },
  nav: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingBottom: 6 },
  roundBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.16)', alignItems: 'center', justifyContent: 'center' },
  navText: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: 'rgba(255,255,255,0.85)' },
  title: { fontFamily: fonts.display, fontSize: 24, lineHeight: 30, color: '#fff', letterSpacing: -0.6, paddingHorizontal: 20, paddingTop: 4, paddingBottom: 14 },
  search: {
    marginHorizontal: 16,
    height: 52,
    borderRadius: 26,
    backgroundColor: '#fff',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 8 },
    elevation: 6,
  },
  searchInput: { flex: 1, fontFamily: fonts.bodyMedium, fontSize: 15.5, color: INK, paddingVertical: 0 },
  body: { flex: 1 },
  bodyIn: { paddingHorizontal: 16, paddingTop: 18, gap: 12 },
  sec: { fontFamily: fonts.bodyExtraBold, fontSize: 12, letterSpacing: 0.8, color: colors.muted, marginHorizontal: 4, marginTop: 2 },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  tile: {
    flexBasis: '47%',
    flexGrow: 1,
    minHeight: 100,
    borderRadius: 20,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: colors.border,
    padding: 14,
    justifyContent: 'space-between',
    gap: 10,
  },
  tileIcon: { width: 36, height: 36, borderRadius: 12, backgroundColor: colors.petrolSoft, alignItems: 'center', justifyContent: 'center' },
  tileTitle: { fontFamily: fonts.bodyExtraBold, fontSize: 14.5, color: INK },
  tileSub: { fontFamily: fonts.bodySemibold, fontSize: 12, color: colors.faint, marginTop: 2 },
  pressed: { opacity: 0.85 },
  list: { backgroundColor: '#fff', borderRadius: 18, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 13 },
  rowLine: { borderTopWidth: 1, borderTopColor: colors.borderSoft },
  rowPressed: { backgroundColor: colors.wash },
  rowText: { flex: 1, gap: 2 },
  rowGroup: { fontFamily: fonts.bodyBold, fontSize: 11.5, color: PETROL },
  rowQ: { fontFamily: fonts.bodySemibold, fontSize: 14.5, lineHeight: 20, color: INK },
  backChip: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 4, height: 32, paddingLeft: 8, paddingRight: 12, borderRadius: 16, backgroundColor: colors.petrolSoft },
  backChipText: { fontFamily: fonts.bodyBold, fontSize: 13, color: PETROL },
  noAnswer: { alignItems: 'center', gap: 4, paddingVertical: 14 },
  noAnswerText: { fontFamily: fonts.body, fontSize: 13.5, color: colors.muted, textAlign: 'center' },
  noAnswerLink: { fontFamily: fonts.bodyExtraBold, fontSize: 13.5, color: PETROL, textDecorationLine: 'underline' },
  shade: { backgroundColor: 'rgba(20,20,22,0.4)' },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: '#fff', borderTopLeftRadius: 26, borderTopRightRadius: 26 },
  grab: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: '#dcdce0', marginTop: 10, marginBottom: 4 },
  sheetIn: { paddingHorizontal: 20, paddingTop: 8, gap: 12 },
  sheetGroup: { fontFamily: fonts.bodyExtraBold, fontSize: 11.5, letterSpacing: 0.6, color: PETROL },
  sheetQ: { fontFamily: fonts.tight, fontSize: 20, lineHeight: 26, color: INK },
  sheetA: { fontFamily: fonts.body, fontSize: 15, lineHeight: 23, color: '#3a3a3e' },
  actBtn: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, height: 42, paddingHorizontal: 16, borderRadius: 21, backgroundColor: PETROL },
  actText: { fontFamily: fonts.bodyBold, fontSize: 14, color: '#fff' },
  vote: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 12, marginTop: 4, borderTopWidth: 1, borderTopColor: colors.borderSoft },
  voteText: { flex: 1, fontFamily: fonts.bodySemibold, fontSize: 13.5, color: colors.muted },
  voteBtn: { height: 34, paddingHorizontal: 14, borderRadius: 17, borderWidth: 1.5, borderColor: colors.border, justifyContent: 'center' },
  voteOn: { borderColor: PETROL, backgroundColor: colors.petrolSoft },
  voteBtnText: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: INK },
  voteOnText: { color: PETROL },
  thanks: { fontFamily: fonts.body, fontSize: 13.5, color: colors.muted },
});
