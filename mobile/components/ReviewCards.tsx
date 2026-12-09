import Ionicons from '@expo/vector-icons/Ionicons';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { teacherCountry } from '../lib/countries';
import { useLang, useT, type T } from '../lib/i18n';
import type { Teacher } from '../lib/teachers-data';
import { colors, fonts } from '../lib/theme';

/**
 * "Öğrencilerim ne diyor" on the teacher profile: the reviews as cards in
 * a row to swipe through, each with the student's (masked) name, their
 * country's flag (migration_135.sql - when they gave one), how long ago,
 * the stars and the text; a long one opens whole in a sheet, as do all of
 * them from "Tüm ... yorumu göster".
 */

const INK = '#141416';
type Review = Teacher['reviews'][number];

// a review longer than this shows "Devamını göster" on its card
const LONG_REVIEW = 150;

/** "bugün", "3 gün önce", "2 hafta önce", "5 ay önce" ... */
export function timeAgo(iso: string, t: T) {
  const at = new Date(iso).getTime();
  if (isNaN(at)) return '';
  const days = Math.floor((Date.now() - at) / 86_400_000);
  if (days < 1) return t("bugün");
  if (days < 2) return t("dün");
  if (days < 7) return t("{0} gün önce", days);
  if (days < 30) return t("{0} hafta önce", Math.floor(days / 7));
  if (days < 365) return t("{0} ay önce", Math.floor(days / 30));
  return t("{0} yıl önce", Math.floor(days / 365));
}

/** the gold coin with a star, beside the big rating */
export function StarCoin() {
  return (
    <View style={styles.coinWrap} accessible={false}>
      <View style={[styles.coin, styles.coinEdge]} />
      <View style={styles.coin}>
        <Ionicons name="star" size={22} color={INK} />
      </View>
    </View>
  );
}

export function ReviewHead({ review }: { review: Review }) {
  const t = useT();
  const { lang } = useLang();
  const country = teacherCountry(review.country, lang);
  return (
    <View style={styles.head}>
      <View style={styles.avatar}>
        <Text style={styles.avatarText}>{review.name.charAt(0).toUpperCase()}</Text>
      </View>
      <View style={styles.headText}>
        <View style={styles.nameRow}>
          <Text style={styles.name} numberOfLines={1}>
            {review.name}
          </Text>
          {!!country?.flag && (
            <Text style={styles.flag} accessibilityLabel={country.name}>
              {country.flag}
            </Text>
          )}
        </View>
        {!!review.date && <Text style={styles.when}>{timeAgo(review.date, t)}</Text>}
      </View>
    </View>
  );
}

export function Stars({ count }: { count: number }) {
  const n = Math.max(0, Math.min(5, Math.round(count)));
  return (
    <Text style={styles.stars} accessibilityLabel={`${n}/5`}>
      {'★'.repeat(n)}
      <Text style={styles.starsOff}>{'★'.repeat(5 - n)}</Text>
    </Text>
  );
}

/** One review in the row: the same height for all, the text cut at 5 lines. */
export function ReviewCard({ review, width, onMore }: { review: Review; width: number; onMore: () => void }) {
  const t = useT();
  const long = review.text.length > LONG_REVIEW;
  return (
    <View style={[styles.card, { width }]}>
      <ReviewHead review={review} />
      <Stars count={review.stars} />
      <Text style={styles.text} numberOfLines={5}>
        {review.text}
      </Text>
      {long && (
        <Pressable onPress={onMore} hitSlop={8} accessibilityRole="button" style={styles.moreWrap}>
          <Text style={styles.more}>{t("Devamını göster")}</Text>
        </Pressable>
      )}
    </View>
  );
}

/** The reviews whole, in a sheet: one (from its card) or all of them. */
export function ReviewsSheet({ reviews, title, onClose }: { reviews: Review[] | null; title: string; onClose: () => void }) {
  const t = useT();
  return (
    <Modal visible={!!reviews} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView style={styles.sheet} edges={['top', 'bottom']}>
        <View style={styles.sheetTop}>
          <Text style={styles.sheetTitle} numberOfLines={1}>
            {title}
          </Text>
          <Pressable onPress={onClose} style={styles.closeBtn} hitSlop={6} accessibilityRole="button" accessibilityLabel={t("Kapat")}>
            <Ionicons name="close" size={22} color={INK} />
          </Pressable>
        </View>
        <ScrollView contentContainerStyle={styles.sheetList}>
          {(reviews || []).map((r, i) => (
            <View key={i} style={[styles.sheetItem, i > 0 && styles.sheetDivided]}>
              <ReviewHead review={r} />
              <Stars count={r.stars} />
              {!!r.text && <Text style={styles.text}>{r.text}</Text>}
            </View>
          ))}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  coinWrap: { width: 52, height: 46, justifyContent: 'center' },
  coin: {
    position: 'absolute',
    left: 0,
    width: 46,
    height: 46,
    borderRadius: 23,
    borderWidth: 2,
    borderColor: INK,
    backgroundColor: '#f7c948',
    alignItems: 'center',
    justifyContent: 'center',
  },
  coinEdge: { left: 5, backgroundColor: '#c98f12' },
  card: {
    minHeight: 300,
    borderWidth: 1.5,
    borderColor: '#dcdce0',
    borderRadius: 4,
    backgroundColor: '#ffffff',
    padding: 18,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  avatar: { width: 54, height: 54, borderRadius: 4, backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: fonts.tight, fontSize: 22, color: colors.champagneText },
  headText: { flex: 1, minWidth: 0 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  name: { flexShrink: 1, fontFamily: fonts.bodySemibold, fontSize: 17, color: INK },
  flag: { fontSize: 18, lineHeight: 22 },
  when: { fontFamily: fonts.body, fontSize: 15, color: colors.muted, marginTop: 3 },
  stars: { marginTop: 16, fontSize: 21, letterSpacing: 4, color: INK },
  starsOff: { color: '#dcdce0' },
  text: { marginTop: 12, fontFamily: fonts.body, fontSize: 16, lineHeight: 25, color: INK },
  moreWrap: { marginTop: 'auto', paddingTop: 14, alignSelf: 'flex-start' },
  more: { fontFamily: fonts.bodySemibold, fontSize: 16, color: INK, textDecorationLine: 'underline' },
  sheet: { flex: 1, backgroundColor: '#ffffff' },
  sheetTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#e8e8ea' },
  sheetTitle: { flex: 1, fontFamily: fonts.tight, fontSize: 22, letterSpacing: -0.6, color: INK },
  closeBtn: { width: 40, height: 40, borderRadius: 10, backgroundColor: '#f0f0f2', alignItems: 'center', justifyContent: 'center' },
  sheetList: { padding: 16, paddingBottom: 40 },
  sheetItem: { paddingVertical: 18 },
  sheetDivided: { borderTopWidth: 1, borderTopColor: '#e8e8ea' },
});
