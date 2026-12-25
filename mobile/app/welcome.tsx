import { Redirect, router } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAuth } from '../lib/auth';
import { select } from '../lib/haptics';
import Photo from '../components/Photo';
import Button from '../components/Button';
import { TEACHERS } from '../lib/teachers-data';
import { colors, fonts } from '../lib/theme';
import { useLang, useT, type Lang } from '../lib/i18n';

/**
 * The first screen (designs H1 + H3), all red: rows of English and Turkish
 * words slide by in the background, three teachers' polaroids drop in on
 * top of them and keep floating, and the words below say what ARMUS is.
 * The language is chosen here, before signing up or in.
 *
 * It follows the launch animation (a red circle with the hand-written
 * ARMUS), so the same wordmark sits at the top.
 */

const NATIVE = Platform.OS !== 'web';
const wordmark = require('../assets/launch-wordmark.png');

// the sliding rows: what people come to ARMUS for, in both languages
const RAILS = [
  { text: 'Speak · IELTS · Travel · Interview · ', opacity: 0.9, duration: 16000, reverse: false },
  { text: 'Merhaba · Hello · Grammar · YDS · ', opacity: 0.26, duration: 19000, reverse: true },
  { text: 'Business · TOEFL · Listen · Write · ', opacity: 0.6, duration: 14000, reverse: false },
  { text: 'Konuş · Dinle · Yaz · Oku · ', opacity: 0.2, duration: 21000, reverse: true },
];

function Rail({ text, opacity, duration, reverse, still }: (typeof RAILS)[number] & { still: boolean }) {
  const [w, setW] = useState(0);
  const x = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!w || still) return;
    const loop = Animated.loop(Animated.timing(x, { toValue: 1, duration, easing: Easing.linear, useNativeDriver: NATIVE }));
    loop.start();
    return () => loop.stop();
  }, [w, still, duration, x]);

  // the row twice: sliding by one copy's width loops seamlessly. Each word
  // is its own text that never shrinks, so the row runs past the screen's
  // edge instead of being squeezed (and cut short) to its width.
  const words = text.split(' ');
  const copy = (key: string, measure: boolean) => (
    <View key={key} style={styles.railCopy} onLayout={measure ? (e) => setW(e.nativeEvent.layout.width) : undefined}>
      {words.map((word, i) => (
        <Text key={i} style={[styles.railText, { opacity }]}>
          {word}{' '}
        </Text>
      ))}
    </View>
  );
  const translateX = x.interpolate({ inputRange: [0, 1], outputRange: reverse ? [-w, 0] : [0, -w] });
  return (
    <View style={styles.rail}>
      <Animated.View style={[styles.railRow, { transform: [{ translateX }] }]}>
        {copy('a', true)}
        {copy('b', false)}
      </Animated.View>
    </View>
  );
}

// where each polaroid lands (a share of the stage), and its tilt before and after
const SPOTS: { left?: number; right?: number; top: number; from: number; to: number }[] = [
  { left: 0.04, top: 0.08, from: -24, to: -8 },
  { right: 0.04, top: 0.02, from: 18, to: 7 },
  { left: 0.3, top: 0.44, from: -12, to: -2 },
];

// Opened without a connection, the app can't renew an old session and lands
// here; once it is renewed, straight to the tabs (it stayed here until the
// app was restarted).
export default function WelcomeScreen() {
  const { session } = useAuth();
  return session ? <Redirect href="/(tabs)" /> : <Welcome />;
}

function Welcome() {
  const t = useT();
  const { lang, setLang } = useLang();
  const { width } = useWindowDimensions();

  const [still, setStill] = useState(false);
  const [stage, setStage] = useState<{ w: number; h: number } | null>(null);
  const drops = useRef(SPOTS.map(() => new Animated.Value(0))).current;
  const bobs = useRef(SPOTS.map(() => new Animated.Value(0))).current;
  const textIn = useRef(new Animated.Value(0)).current;

  const photos = useMemo(() => TEACHERS.filter((teacher) => teacher.photo).slice(0, 3), []);
  const card = Math.min(width * 0.38, 170);

  useEffect(() => {
    let cancelled = false;
    let loops: Animated.CompositeAnimation[] = [];
    AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then((reduce) => {
        if (cancelled) return;
        if (reduce) {
          // "reduce motion": everything in place, nothing moving
          setStill(true);
          drops.forEach((d) => d.setValue(1));
          textIn.setValue(1);
          return;
        }
        Animated.parallel([
          Animated.stagger(
            220,
            drops.map((d) => Animated.spring(d, { toValue: 1, friction: 7, tension: 38, useNativeDriver: NATIVE }))
          ),
          Animated.timing(textIn, { toValue: 1, delay: 650, duration: 600, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }),
        ]).start(() => {
          if (cancelled) return;
          // then they keep floating, each on its own beat
          loops = bobs.map((b, i) =>
            Animated.loop(
              Animated.sequence([
                Animated.timing(b, { toValue: 1, delay: i * 400, duration: 2300, easing: Easing.inOut(Easing.sin), useNativeDriver: NATIVE }),
                Animated.timing(b, { toValue: 0, duration: 2300, easing: Easing.inOut(Easing.sin), useNativeDriver: NATIVE }),
              ])
            )
          );
          loops.forEach((l) => l.start());
        });
      });
    return () => {
      cancelled = true;
      loops.forEach((l) => l.stop());
    };
  }, [drops, bobs, textIn]);

  function goTo(path: '/(auth)/get-started' | '/(auth)/login') {
    router.replace(path);
  }

  // the three cards as one group, centred in the stage's height (a tall
  // phone left a gap under them); the word rows run through its middle
  const cardH = card * 1.18;
  const groupH = stage ? Math.max(...SPOTS.map((sp) => Math.min(sp.top * stage.h, Math.max(0, stage.h - cardH - 6)) + cardH)) : 0;
  const stageTop = stage ? Math.max(0, (stage.h - groupH) / 2) : 0;

  const rise = { opacity: textIn, transform: [{ translateY: textIn.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }) }] };

  return (
    <View style={styles.screen}>
      <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
        <View style={styles.header}>
          <Image source={wordmark} resizeMode="contain" style={styles.wordmark} accessibilityLabel="ARMUS" />
        </View>

        <View
          style={styles.stage}
          onLayout={(e) => setStage({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <View style={[styles.rails, { top: stageTop + groupH * 0.42 }]} pointerEvents="none">
            {RAILS.map((r) => (
              <Rail key={r.text} {...r} still={still} />
            ))}
          </View>

          {stage &&
            photos.map((teacher, i) => {
              const spot = SPOTS[i];
              // the lowest card never runs off a short stage
              const top = stageTop + Math.min(spot.top * stage.h, Math.max(0, stage.h - cardH - 6));
              const side = spot.left !== undefined ? { left: spot.left * stage.w } : { right: (spot.right ?? 0) * stage.w };
              return (
                <Animated.View
                  key={teacher.id}
                  style={[
                    styles.pola,
                    side,
                    {
                      top,
                      width: card,
                      zIndex: i === 2 ? 3 : 2,
                      transform: [
                        { translateY: drops[i].interpolate({ inputRange: [0, 1], outputRange: [-stage.h - cardH, 0] }) },
                        { translateY: bobs[i].interpolate({ inputRange: [0, 1], outputRange: [0, -6] }) },
                        { rotate: drops[i].interpolate({ inputRange: [0, 1], outputRange: [`${spot.from}deg`, `${spot.to}deg`] }) },
                      ],
                    },
                  ]}
                >
                  <Photo uri={teacher.photo!} style={styles.polaPhoto} />
                  <Text style={styles.polaName} numberOfLines={1}>
                    {teacher.name}
                  </Text>
                </Animated.View>
              );
            })}
        </View>

        <Animated.View style={[styles.bottom, rise]}>
          <Text style={[styles.title, lang === 'en' && styles.titleEn]}>{t('Sana uygun öğretmeni bul.')}</Text>
          <Text style={styles.subtitle}>{t('Hedefine, seviyene ve bütçene göre seçtiğin bir öğretmenle birebir ilerle.')}</Text>

          {/* the language, chosen before signing up or in */}
          <View style={styles.langRow} accessibilityRole="radiogroup">
            {(
              [
                ['tr', 'TR', 'Türkçe'],
                ['en', 'EN', 'English'],
              ] as [Lang, string, string][]
            ).map(([code, short, name]) => {
              const on = lang === code;
              return (
                <Pressable
                  key={code}
                  onPress={() => {
                    select();
                    setLang(code);
                  }}
                  style={({ pressed }) => [styles.langBtn, on && styles.langBtnOn, pressed && { opacity: 0.85 }]}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={name}
                >
                  <Text style={[styles.langCode, on && styles.langOnText]}>{short}</Text>
                  <Text style={[styles.langName, on && styles.langOnText]}>{name}</Text>
                </Pressable>
              );
            })}
          </View>

          <Button label={t('Başla')} onPress={() => goTo('/(auth)/get-started')} />
          <Text style={styles.signInRow}>
            {t('Zaten hesabın var mı?')}{' '}
            <Text style={styles.signInLink} onPress={() => goTo('/(auth)/login')}>
              {t('Giriş yap')}
            </Text>
          </Text>
        </Animated.View>
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.header },
  safe: { flex: 1, backgroundColor: 'transparent' },
  header: { alignItems: 'center', paddingTop: 10 },
  wordmark: { width: 96, height: 96 * (240 / 780), tintColor: colors.red },

  stage: { flex: 1, minHeight: 220, marginTop: 8 },
  rails: { position: 'absolute', left: -40, right: -40, gap: 2, transform: [{ rotate: '-6deg' }] },
  rail: { overflow: 'hidden' },
  railRow: { flexDirection: 'row', alignSelf: 'flex-start' },
  railCopy: { flexDirection: 'row', flexShrink: 0 },
  railText: { fontFamily: fonts.displayBlack, fontSize: 32, lineHeight: 40, letterSpacing: -1, color: colors.red, flexShrink: 0 },

  pola: {
    position: 'absolute',
    backgroundColor: '#ffffff',
    padding: 6,
    paddingBottom: 24,
    borderRadius: 4,
    shadowColor: '#28040a',
    shadowOpacity: 0.18,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 10 },
    elevation: 10,
  },
  polaPhoto: { width: '100%', aspectRatio: 1, borderRadius: 3, backgroundColor: '#eeeeee' },
  polaName: { position: 'absolute', left: 9, right: 9, bottom: 5, fontFamily: fonts.bodyBold, fontSize: 11, color: '#3a2a2a' },

  bottom: { paddingHorizontal: 24, paddingBottom: 14 },
  title: {
    fontFamily: fonts.displayBlack,
    fontSize: 32,
    lineHeight: 36,
    color: colors.ink,
    letterSpacing: -0.8,
    marginBottom: 10,
  },
  // English runs longer: one step smaller
  titleEn: { fontSize: 28, lineHeight: 32 },
  subtitle: { fontFamily: fonts.body, fontSize: 14.5, lineHeight: 21, color: colors.muted, marginBottom: 18 },
  langRow: { flexDirection: 'row', gap: 10, marginBottom: 12 },
  langBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 44,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: colors.border,
  },
  langBtnOn: { borderColor: colors.red, backgroundColor: colors.redSoft },
  langCode: { fontFamily: fonts.bodyExtraBold, fontSize: 11.5, color: colors.faint },
  langName: { fontFamily: fonts.bodyBold, fontSize: 14.5, color: colors.ink },
  langOnText: { color: colors.red },
  signInRow: { fontFamily: fonts.body, fontSize: 14, color: colors.muted, textAlign: 'center', marginTop: 14 },
  signInLink: { fontFamily: fonts.bodyBold, color: colors.red, textDecorationLine: 'underline' },
});
