import Ionicons from '@expo/vector-icons/Ionicons';
import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Easing,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { FeedbackKey, FeedbackSummary } from '../lib/firstLessonFeedback';
import { useT } from '../lib/i18n';
import type { Teacher } from '../lib/teachers-data';
import { colors, fonts } from '../lib/theme';
import { ReviewHead, Stars, timeAgo } from './ReviewCards';

/**
 * "Yorumlar": all of a teacher's reviews, opened from "Tüm ... yorumu
 * göster" on their profile - the rating large with the star coin, how the
 * stars spread from 5 to 1, what students said after their first lesson
 * (from 3 answers up), then every review with a little about its student:
 * lessons with this teacher, the last one, their goal (migration_136.sql).
 *
 * Motion (design 4, "gold tick"), quiet and played once on opening: the
 * rating's digits roll into place like a mechanical counter, the coin
 * turns once, a gold line draws under it, the star bars fill one by one,
 * the cards slide in, and each review's band fills in from the left when
 * it scrolls into view. Native driver only; nothing moves with "reduce
 * motion" on.
 */

const NATIVE = Platform.OS !== 'web';
const INK = '#141416';
const NAVY_BG = '#eef1fa';
const LINE = 78; // the rating's line height - one step of the digit roll
const EASE = Easing.bezier(0.65, 0, 0.35, 1);

const GOAL_LABELS: Record<string, string> = {
  yds: 'YDS',
  ielts: 'IELTS',
  work: 'İş İngilizcesi',
  speaking: 'Konuşma',
  travel: 'Seyahat',
  school: 'Okul',
};

const ASPECT_ICONS: Record<FeedbackKey, keyof typeof Ionicons.glyphMap> = {
  corrected_mistakes: 'create-outline',
  asked_goals: 'locate-outline',
  taught_new: 'bulb-outline',
  gave_speaking_time: 'chatbubbles-outline',
  fit_level: 'stats-chart-outline',
  explained_clearly: 'checkmark-circle-outline',
};

// a student with this many lessons with the teacher is a long-term one
const LONG_TERM_LESSONS = 10;
// ... and "actively learning" while their last lesson is this recent
const ACTIVE_DAYS = 30;

type Review = Teacher['reviews'][number];

function useReduceMotion() {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled()
      .then(setReduce)
      .catch(() => {});
  }, []);
  return reduce;
}

function run(value: Animated.Value, duration: number, delay: number, reduce: boolean) {
  value.setValue(reduce ? 1 : 0);
  if (reduce) return;
  Animated.timing(value, { toValue: 1, duration, delay, easing: EASE, useNativeDriver: NATIVE }).start();
}

/** One digit of the rating, at the bottom of a column of six that rolls up to it. */
function RollDigit({ digit, progress }: { digit: number; progress: Animated.Value }) {
  const column = [5, 4, 3, 2, 1, 0].map((k) => (digit - k + 10) % 10);
  return (
    <View style={styles.rollClip}>
      <Animated.View style={{ transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [0, -5 * LINE] }) }] }}>
        {column.map((d, i) => (
          <Text key={i} style={styles.score}>
            {d}
          </Text>
        ))}
      </Animated.View>
    </View>
  );
}

function ReviewItem({ review, shown, width, reduce }: { review: Review; shown: boolean; width: number; reduce: boolean }) {
  const t = useT();
  const value = useRef(new Animated.Value(reduce ? 1 : 0)).current;
  const played = useRef(false);
  useEffect(() => {
    if (!shown || played.current) return;
    played.current = true;
    run(value, 900, 0, reduce);
  }, [shown, value, reduce]);

  const lessons = review.lessons ?? 0;
  const longTerm = lessons >= LONG_TERM_LESSONS;
  const lastAt = review.lastLessonAt ? new Date(review.lastLessonAt).getTime() : NaN;
  const active = !isNaN(lastAt) && Date.now() - lastAt < ACTIVE_DAYS * 86_400_000;
  const goal = review.goal ? GOAL_LABELS[review.goal] : null;

  return (
    <Animated.View style={[styles.card, { opacity: value.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, 1, 1] }) }]}>
      {longTerm && (
        <View style={styles.band}>
          {/* the band's colour fills in from the left */}
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              styles.bandFill,
              { transform: [{ translateX: value.interpolate({ inputRange: [0, 1], outputRange: [-width, 0] }) }] },
            ]}
          />
          <Ionicons name="school-outline" size={18} color={INK} />
          <Text style={styles.bandText} numberOfLines={1}>
            <Text style={styles.bandStrong}>{t("Uzun süreli öğrenci")}</Text>
            {active ? <Text style={styles.bandSoft}>{` · ${t("Aktif öğreniyor")}`}</Text> : null}
          </Text>
        </View>
      )}
      <View style={styles.cardIn}>
        <ReviewHead review={review} />
        {(lessons > 0 || !isNaN(lastAt) || !!goal) && (
          <View style={styles.chips}>
            {lessons > 0 && (
              <View style={[styles.chip, styles.chipHl]}>
                <Text style={[styles.chipText, styles.chipTextHl]}>{t("{0} ders", lessons)}</Text>
              </View>
            )}
            {!isNaN(lastAt) && (
              <View style={styles.chip}>
                <Text style={styles.chipText}>{t("Son ders: {0}", timeAgo(review.lastLessonAt as string, t))}</Text>
              </View>
            )}
            {!!goal && (
              <View style={styles.chip}>
                <Text style={styles.chipText}>{t("Hedef: {0}", t(goal))}</Text>
              </View>
            )}
          </View>
        )}
        <View style={styles.starsGap}>
          <Stars count={review.stars} />
        </View>
        {!!review.text && <Text style={styles.text}>{review.text}</Text>}
      </View>
    </Animated.View>
  );
}

export default function ReviewsPage({
  visible,
  teacher,
  reviewCount,
  feedback,
  onClose,
  onBook,
  bookLabel,
  onMessage,
  messaging,
}: {
  visible: boolean;
  teacher: Teacher;
  reviewCount: number;
  feedback: FeedbackSummary | null;
  onClose: () => void;
  onBook: () => void;
  bookLabel: string;
  onMessage?: () => void;
  messaging?: boolean;
}) {
  const t = useT();
  const reduce = useReduceMotion();
  // the insets from the app's own provider: a <SafeAreaView> inside this
  // full-screen Modal measured nothing the first time the page opened, and
  // the back arrow sat under the clock
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const contentWidth = width - 32;

  const roll = useRef(new Animated.Value(0)).current;
  const coin = useRef(new Animated.Value(0)).current;
  const gold = useRef(new Animated.Value(0)).current;
  const bars = useRef([0, 1, 2, 3, 4].map(() => new Animated.Value(0))).current;
  const cards = useRef([0, 1, 2, 3, 4, 5].map(() => new Animated.Value(0))).current;
  const [trackWidth, setTrackWidth] = useState(0);

  // the reviews that have scrolled into view (each one's band fills once)
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const revealedRef = useRef(new Set<number>());
  const cardY = useRef<Record<number, number>>({});
  const scrollY = useRef(0);
  const viewHeight = useRef(0);

  function checkReveal() {
    const bottom = scrollY.current + (viewHeight.current || 700) * 0.9;
    const next = Object.entries(cardY.current).filter(([i, y]) => y < bottom && !revealedRef.current.has(Number(i)));
    if (!next.length) return;
    next.forEach(([i]) => revealedRef.current.add(Number(i)));
    setRevealed(new Set(revealedRef.current));
  }

  // played on every opening
  useEffect(() => {
    if (!visible) return;
    revealedRef.current = new Set();
    setRevealed(new Set());
    scrollY.current = 0;
    run(roll, 1300, 200, reduce);
    run(coin, 1100, 300, reduce);
    run(gold, 1200, 200, reduce);
    bars.forEach((v, i) => run(v, 900, 600 + i * 110, reduce));
    cards.forEach((v, i) => run(v, 900, 800 + i * 100, reduce));
    // the first reviews already in view
    const timer = setTimeout(checkReveal, 650);
    return () => clearTimeout(timer);
  }, [visible, reduce]);

  const rating = teacher.rating;
  const ratingText = rating == null ? '' : Number.isInteger(rating) ? String(rating) : rating.toFixed(1);

  // how the stars spread, from the reviews themselves
  const counts = [5, 4, 3, 2, 1].map((s) => teacher.reviews.filter((r) => Math.round(r.stars) === s).length);
  const total = counts.reduce((a, b) => a + b, 0) || 1;

  const aspects = (feedback?.stats || [])
    .filter((s) => s.answered > 0 && s.yes / s.answered >= 0.5)
    .map((s) => ({ ...s, pct: Math.round((s.yes / s.answered) * 100) }))
    .sort((a, b) => b.pct - a.pct);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      // Android draws it under the status / navigation bars too, so the same insets apply
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <View style={styles.topBar}>
          <Pressable onPress={onClose} style={styles.iconBtn} hitSlop={4} accessibilityRole="button" accessibilityLabel={t("Geri")}>
            <Ionicons name="arrow-back" size={24} color={INK} />
          </Pressable>
          <Text style={styles.topTitle} accessibilityRole="header">
            {t("Yorumlar")}
          </Text>
        </View>

        <ScrollView
          style={styles.screen}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={32}
          onScroll={(e) => {
            scrollY.current = e.nativeEvent.contentOffset.y;
            checkReveal();
          }}
          onLayout={(e) => {
            viewHeight.current = e.nativeEvent.layout.height;
          }}
        >
          <View style={styles.summary}>
            <View>
              {rating != null && (
                <View style={styles.scoreRow} accessible accessibilityLabel={`${ratingText} / 5`}>
                  <View style={styles.scoreDigits}>
                    {ratingText.split('').map((ch, i) =>
                      /\d/.test(ch) ? (
                        <RollDigit key={i} digit={Number(ch)} progress={roll} />
                      ) : (
                        <Text key={i} style={styles.score}>
                          {ch}
                        </Text>
                      )
                    )}
                  </View>
                  <Animated.View
                    style={[
                      styles.coinWrap,
                      {
                        transform: [
                          { perspective: 400 },
                          { rotateY: coin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) },
                          { scale: coin.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1, 1.06, 1] }) },
                        ],
                      },
                    ]}
                  >
                    <View style={[styles.coin, styles.coinEdge]} />
                    <View style={styles.coin}>
                      <Ionicons name="star" size={22} color={INK} />
                    </View>
                  </Animated.View>
                </View>
              )}
              <Text style={styles.count}>{t("{0} yorum", reviewCount)}</Text>
            </View>
            <View style={styles.dist}>
              {[5, 4, 3, 2, 1].map((s, i) => {
                const fill = trackWidth * (counts[i] / total);
                return (
                  <View key={s} style={styles.distRow}>
                    <Text style={styles.distLabel}>{s}</Text>
                    <View style={styles.track} onLayout={i === 0 ? (e) => setTrackWidth(e.nativeEvent.layout.width - 4) : undefined}>
                      <Animated.View
                        style={[
                          styles.trackFill,
                          { width: fill, transform: [{ translateX: bars[i].interpolate({ inputRange: [0, 1], outputRange: [-fill, 0] }) }] },
                        ]}
                      />
                    </View>
                  </View>
                );
              })}
            </View>
          </View>

          {/* the gold line draws in from the left */}
          <View style={styles.goldClip}>
            <Animated.View
              style={{ width: contentWidth, transform: [{ translateX: gold.interpolate({ inputRange: [0, 1], outputRange: [-contentWidth, 0] }) }] }}
            >
              <LinearGradient colors={['#c98f12', '#f7c948', '#c98f12']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={styles.goldLine} />
            </Animated.View>
          </View>

          {aspects.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.aspects} contentContainerStyle={styles.aspectsContent}>
              {aspects.map((a, i) => {
                const v = cards[Math.min(i, cards.length - 1)];
                return (
                  <Animated.View
                    key={a.key}
                    style={[
                      styles.aspect,
                      { opacity: v, transform: [{ translateX: v.interpolate({ inputRange: [0, 1], outputRange: [40, 0] }) }] },
                    ]}
                  >
                    <View style={styles.aspectTop}>
                      <Text style={styles.aspectPct}>%{a.pct}</Text>
                      <Ionicons name={ASPECT_ICONS[a.key]} size={26} color={INK} />
                    </View>
                    <Text style={styles.aspectLabel}>{t(a.statement)}</Text>
                  </Animated.View>
                );
              })}
            </ScrollView>
          )}

          <Text style={styles.listTitle}>{t("{0} yorum", teacher.reviews.length)}</Text>

          {teacher.reviews.map((r, i) => (
            <View
              key={i}
              style={styles.cardSlot}
              onLayout={(e) => {
                cardY.current[i] = e.nativeEvent.layout.y;
                checkReveal();
              }}
            >
              <ReviewItem review={r} shown={revealed.has(i)} width={contentWidth} reduce={reduce} />
            </View>
          ))}
        </ScrollView>

        <View style={[styles.bar, { paddingBottom: styles.bar.paddingBottom + insets.bottom }]}>
          <LinearGradient colors={['rgba(255,255,255,0)', '#ffffff']} style={styles.barFade} pointerEvents="none" />
          {!!onMessage && (
            <Pressable onPress={onMessage} disabled={messaging} style={styles.msgBtn} accessibilityRole="button" accessibilityLabel={t("Mesaj gönder")}>
              {messaging ? <ActivityIndicator color={INK} /> : <Ionicons name="chatbox-ellipses-outline" size={23} color={INK} />}
            </Pressable>
          )}
          <Pressable onPress={onBook} style={({ pressed }) => [styles.cta, { opacity: pressed ? 0.88 : 1 }]} accessibilityRole="button">
            <Text style={styles.ctaText}>{bookLabel}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#ffffff' },
  topBar: { height: 52, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, borderBottomWidth: 1, borderBottomColor: '#e8e8ea' },
  iconBtn: { width: 44, height: 44, borderRadius: 6, alignItems: 'center', justifyContent: 'center', zIndex: 1 },
  topTitle: { position: 'absolute', left: 0, right: 0, textAlign: 'center', fontFamily: fonts.tight, fontSize: 19, letterSpacing: -0.4, color: INK },
  content: { paddingHorizontal: 16, paddingTop: 26, paddingBottom: 40 },
  summary: { flexDirection: 'row', alignItems: 'center', gap: 22 },
  scoreRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  scoreDigits: { flexDirection: 'row' },
  rollClip: { height: LINE, overflow: 'hidden' },
  score: { fontFamily: fonts.tight, fontSize: 74, lineHeight: LINE, height: LINE, letterSpacing: -3, color: INK, fontVariant: ['tabular-nums'] },
  coinWrap: { width: 52, height: 48, justifyContent: 'center' },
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
  count: { fontFamily: fonts.body, fontSize: 16, color: colors.muted, marginTop: 6 },
  dist: { flex: 1, gap: 9 },
  distRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  distLabel: { width: 10, fontFamily: fonts.tightSemibold, fontSize: 15, color: '#55555b', textAlign: 'center' },
  track: { flex: 1, height: 12, borderRadius: 4, borderWidth: 2, borderColor: INK, overflow: 'hidden' },
  trackFill: { position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: INK },
  goldClip: { marginTop: 24, height: 2, overflow: 'hidden' },
  goldLine: { height: 2 },
  aspects: { marginTop: 22, marginHorizontal: -16 },
  aspectsContent: { gap: 10, paddingHorizontal: 16 },
  aspect: { width: 168, borderRadius: 6, backgroundColor: '#f4f4f6', padding: 16, gap: 10 },
  aspectTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  aspectPct: { fontFamily: fonts.tight, fontSize: 21, letterSpacing: -0.4, color: INK },
  aspectLabel: { fontFamily: fonts.bodySemibold, fontSize: 15, lineHeight: 20, color: INK },
  listTitle: { marginTop: 30, marginBottom: 16, fontFamily: fonts.tight, fontSize: 28, letterSpacing: -1, color: INK },
  cardSlot: { marginBottom: 14 },
  card: { borderWidth: 1.5, borderColor: '#e4e4e7', borderRadius: 6, overflow: 'hidden', backgroundColor: '#ffffff' },
  band: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 12, overflow: 'hidden' },
  bandFill: { backgroundColor: NAVY_BG },
  bandText: { flex: 1, fontFamily: fonts.body, fontSize: 14, color: '#3b4570' },
  bandStrong: { fontFamily: fonts.bodyBold, color: INK },
  bandSoft: { color: '#3b4570' },
  cardIn: { padding: 16 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 14 },
  chip: { borderRadius: 4, backgroundColor: '#f2f2f4', paddingHorizontal: 9, paddingVertical: 5 },
  chipHl: { backgroundColor: '#e3e8f7' },
  chipText: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: INK },
  chipTextHl: { color: '#243270' },
  starsGap: { marginTop: -2 },
  text: { marginTop: 12, fontFamily: fonts.body, fontSize: 16, lineHeight: 25, color: INK },
  bar: { flexDirection: 'row', gap: 12, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 14, backgroundColor: '#ffffff' },
  barFade: { position: 'absolute', left: 0, right: 0, top: -28, height: 28 },
  msgBtn: {
    width: 50,
    height: 50,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: '#dcdce0',
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cta: { flex: 1, height: 50, borderRadius: 6, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'center' },
  ctaText: { fontFamily: fonts.tightSemibold, fontSize: 17, letterSpacing: -0.2, color: '#ffffff' },
});
