import Ionicons from '@expo/vector-icons/Ionicons';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { LayoutAnimation, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useLightStatusBar } from '../../components/Band';
import { motionReduced } from '../../components/SlotPicker';
import { DOC_ROUTES, SUMMARIES, pick, type HelpBlock } from '../../lib/help';
import { HELP_DOCS } from '../../lib/helpContent';
import { useLang, useT } from '../../lib/i18n';
import { colors, fonts } from '../../lib/theme';

/**
 * Kullanım Şartları, Gizlilik Politikası and Öğretmen Etik Kuralları in
 * the app (design 2): petrol header with the date it was last updated, a
 * short "Kısaca" card on top (it says it doesn't replace the text), then
 * every section of the website's text, opening one at a time or all at
 * once. /help/kullanim-sartlari, /help/gizlilik, /help/etik.
 */

const PETROL = colors.petrol;
const INK = '#141416';

export default function HelpDocument() {
  const t = useT();
  const { lang } = useLang();
  const insets = useSafeAreaInsets();
  useLightStatusBar();
  const { doc: route } = useLocalSearchParams<{ doc: string }>();
  // an own key only: armus://help/constructor (or toString, __proto__)
  // found Object.prototype's member, and the screen crashed the app
  const id = route && Object.prototype.hasOwnProperty.call(DOC_ROUTES, route) ? DOC_ROUTES[route] : 'terms';
  const doc = HELP_DOCS[id];
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const allOpen = open.size === doc.sections.length;

  function animate() {
    if (!motionReduced()) LayoutAnimation.configureNext(LayoutAnimation.create(220, 'easeInEaseOut', 'opacity'));
  }
  function toggle(i: number) {
    animate();
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }
  function toggleAll() {
    animate();
    setOpen(allOpen ? new Set() : new Set(doc.sections.map((_, i) => i)));
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.head, { paddingTop: insets.top + 4 }]}>
        <View style={styles.nav}>
          <Pressable onPress={() => router.back()} style={styles.roundBtn} hitSlop={6} accessibilityRole="button" accessibilityLabel={t('Geri')}>
            <Ionicons name="chevron-back" size={21} color="#fff" />
          </Pressable>
          {!!doc.updated && <Text style={styles.updated}>{pick(doc.updated, lang)}</Text>}
        </View>
        <Text style={styles.title} accessibilityRole="header">
          {pick(doc.title, lang)}
        </Text>
      </View>

      <ScrollView style={styles.fill} contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 28 }]} showsVerticalScrollIndicator={false}>
        <View style={styles.summary}>
          <Text style={styles.summaryTitle}>{t('Kısaca')}</Text>
          {SUMMARIES[id].map((s, i) => (
            <View key={i} style={styles.bullet}>
              <View style={styles.dot} />
              <Text style={styles.summaryText}>{pick(s, lang)}</Text>
            </View>
          ))}
          <Text style={styles.summaryNote}>{t('Bu kısa özet tam metnin yerine geçmez; bağlayıcı olan aşağıdaki metindir.')}</Text>
        </View>

        {doc.intro.map((p, i) => (
          <Text key={i} style={styles.intro}>
            {pick(p, lang)}
          </Text>
        ))}

        <Pressable onPress={toggleAll} style={styles.allBtn} hitSlop={8} accessibilityRole="button">
          <Text style={styles.allText}>{allOpen ? t('Tümünü kapat') : t('Tümünü aç')}</Text>
        </Pressable>

        {doc.sections.map((s, i) => {
          const isOpen = open.has(i);
          return (
            <View key={i} style={styles.section}>
              <Pressable
                onPress={() => toggle(i)}
                style={styles.sectionHead}
                accessibilityRole="button"
                accessibilityState={{ expanded: isOpen }}
              >
                <Text style={styles.sectionTitle}>{pick(s.title, lang)}</Text>
                <Ionicons name={isOpen ? 'chevron-up' : 'chevron-down'} size={18} color={PETROL} />
              </Pressable>
              {isOpen && (
                <View style={styles.sectionBody}>
                  {s.blocks.map((b, j) => (
                    <Block key={j} block={b} lang={lang} />
                  ))}
                </View>
              )}
            </View>
          );
        })}

        {!!doc.note && <Text style={styles.note}>{pick(doc.note, lang)}</Text>}
        <Pressable onPress={() => router.push('/help/contact')} style={({ pressed }) => [styles.contact, pressed && { opacity: 0.85 }]} accessibilityRole="button">
          <Ionicons name="chatbubble-ellipses-outline" size={17} color={PETROL} />
          <Text style={styles.contactText}>{t('Bir sorun mu var? Bize yaz')}</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

function Block({ block: b, lang }: { block: HelpBlock; lang: 'tr' | 'en' }) {
  if (b.type === 'row') {
    return (
      <View style={[styles.row, b.head && styles.rowHead]}>
        {b.cells.map((c, i) => (
          <Text key={i} style={[styles.cell, i > 0 && styles.cellRight, b.head && styles.cellHead]}>
            {pick(c, lang)}
          </Text>
        ))}
      </View>
    );
  }
  if (b.type === 'h3') return <Text style={styles.h3}>{pick(b, lang)}</Text>;
  if (b.type === 'li')
    return (
      <View style={styles.bullet}>
        <View style={[styles.dot, styles.dotInk]} />
        <Text style={styles.p}>{pick(b, lang)}</Text>
      </View>
    );
  return <Text style={styles.p}>{pick(b, lang)}</Text>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  fill: { flex: 1 },
  head: { backgroundColor: PETROL, borderBottomLeftRadius: 10, borderBottomRightRadius: 10, paddingBottom: 18 },
  nav: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingBottom: 6 },
  roundBtn: { width: 40, height: 40, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.16)', alignItems: 'center', justifyContent: 'center' },
  updated: { flex: 1, fontFamily: fonts.bodySemibold, fontSize: 13, color: 'rgba(255,255,255,0.85)' },
  title: { fontFamily: fonts.display, fontSize: 25, lineHeight: 31, color: '#fff', letterSpacing: -0.6, paddingHorizontal: 20, paddingTop: 4 },
  body: { paddingHorizontal: 16, paddingTop: 18, gap: 10 },
  summary: { backgroundColor: '#fff', borderRadius: 8, borderWidth: 1, borderColor: '#cfe2df', padding: 16, gap: 8 },
  summaryTitle: { fontFamily: fonts.tight, fontSize: 15.5, color: PETROL },
  bullet: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: PETROL, marginTop: 8 },
  dotInk: { backgroundColor: colors.faint },
  summaryText: { flex: 1, fontFamily: fonts.body, fontSize: 14, lineHeight: 21, color: '#3a3a3e' },
  summaryNote: { fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: colors.faint, marginTop: 2 },
  intro: { fontFamily: fonts.body, fontSize: 14, lineHeight: 21, color: colors.muted, marginHorizontal: 4, marginTop: 4 },
  allBtn: { alignSelf: 'flex-end', marginRight: 4 },
  allText: { fontFamily: fonts.bodyBold, fontSize: 13, color: PETROL, textDecorationLine: 'underline' },
  section: { backgroundColor: '#fff', borderRadius: 8, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 14 },
  sectionTitle: { flex: 1, fontFamily: fonts.bodyBold, fontSize: 14.5, lineHeight: 20, color: INK },
  sectionBody: { paddingHorizontal: 14, paddingBottom: 14, gap: 8 },
  h3: { fontFamily: fonts.bodyExtraBold, fontSize: 14.5, color: INK, marginTop: 4 },
  p: { flex: 1, fontFamily: fonts.body, fontSize: 14, lineHeight: 22, color: '#3a3a3e' },
  row: { flexDirection: 'row', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.borderSoft },
  rowHead: { borderBottomColor: colors.border },
  cell: { flex: 1, fontFamily: fonts.body, fontSize: 14, color: '#3a3a3e', fontVariant: ['tabular-nums'] },
  cellRight: { textAlign: 'right' },
  cellHead: { fontFamily: fonts.bodyBold, color: INK },
  note: { fontFamily: fonts.body, fontSize: 13, lineHeight: 20, color: colors.muted, marginHorizontal: 4, marginTop: 6 },
  contact: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    height: 42,
    paddingHorizontal: 15,
    borderRadius: 8,
    backgroundColor: colors.petrolSoft,
    marginTop: 4,
  },
  contactText: { fontFamily: fonts.bodyBold, fontSize: 14, color: PETROL },
});
