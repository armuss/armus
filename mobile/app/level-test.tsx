import Ionicons from '@expo/vector-icons/Ionicons';
import * as Sharing from 'expo-sharing';
import { router, Stack, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import {
  Animated,
  BackHandler,
  Easing,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type ViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle } from 'react-native-svg';
import { captureRef } from 'react-native-view-shot';

import { useLightStatusBar } from '../components/Band';
import { motionReduced } from '../components/SlotPicker';
import { confirmAsync } from '../lib/dialogs';
import { useT } from '../lib/i18n';
import {
  QUESTION_COUNT,
  QUESTION_SECONDS,
  drawLevelTest,
  getSeenQuestions,
  levelBand,
  rememberQuestions,
  saveLevelTestResult,
  scoreLevelTest,
  weakestSkill,
  type Goal,
  type Level,
  type LevelTestResult,
  type Question,
  type Skill,
} from '../lib/levelTest';
import { colors, fonts } from '../lib/theme';

/**
 * The free level test, in the app (design 2, "Kart destesi"): on petrol,
 * every question is a card from a deck - answer it and it flies off, the
 * next one rises from the deck behind it. A ring on the card's corner is
 * the minute for that question. At the end a level card turns over: the
 * level, its name and the three skills, to share as a picture.
 *
 * The questions, the draw and the scoring are the website's
 * (lib/levelTest.ts); the result goes into the student's account like the
 * website's, and "Sana uygun öğretmeni seç" opens Keşfet at that level.
 */

const NATIVE = Platform.OS !== 'web';
const CREAM = '#f3f0e8';
const PETROL = colors.petrol;
const INK = '#141416';

const GOALS: [Goal, string, ComponentProps<typeof Ionicons>['name']][] = [
  ['yds', 'YDS / YÖKDİL', 'document-text-outline'],
  ['ielts', 'IELTS / TOEFL', 'globe-outline'],
  ['work', 'İş için', 'briefcase-outline'],
  ['speaking', 'Konuşma pratiği', 'chatbubbles-outline'],
  ['travel', 'Seyahat', 'airplane-outline'],
  ['school', 'Okul / üniversite', 'school-outline'],
];
const NAME: Record<Level, string> = { A1: 'Başlangıç', A2: 'Temel', B1: 'Orta seviye', B2: 'Orta üstü', C1: 'İleri', C2: 'Ustalık' };
const DESC: Record<Level, string> = {
  A1: 'Basit kelimeleri ve kalıpları tanıyorsun. Kendini tanıtmak ve günlük ihtiyaçlarını anlatmak ilk hedefin.',
  A2: 'Günlük basit konuşmaları ve kısa metinleri anlıyorsun. Geçmiş ve gelecek zamanları rahat kullanmak sıradaki adımın.',
  B1: 'Günlük konuları anlayıp kendini ifade edebiliyorsun. Karmaşık cümlelerde ve akıcı konuşmada zorlanıyorsun.',
  B2: 'Çoğu konuda akıcı konuşup uzun metinleri anlayabiliyorsun. İnce anlam farkları ve akademik dil sıradaki hedefin.',
  C1: "İngilizceyi iş ve akademik ortamda etkili kullanıyorsun. Doğal ifadeler ve üslup inceliği seni C2'ye taşır.",
  C2: 'İngilizcen anadil seviyesine çok yakın. Pratiği sürdürmek ve uzmanlık alanında derinleşmek sana kalıyor.',
};
const SKILL: Record<Skill, string> = { grammar: 'Dil bilgisi', vocabulary: 'Kelime', reading: 'Okuma' };
const FOCUS: Record<Skill, string> = { grammar: 'dil bilgisi', vocabulary: 'kelime dağarcığı', reading: 'okuma ve anlama' };
const ADVICE: Record<Goal, string> = {
  yds: "YDS'de kelime ve okuma ağırlıklı; sınav deneyimi olan bir öğretmen seç.",
  ielts: 'IELTS dört beceriyi ölçer; konuşma ve yazmayı da çalıştıran bir öğretmen seç.',
  work: 'Toplantı, sunum ve e-posta pratiği yaptıran bir öğretmen seç.',
  speaking: 'Derslerin çoğunu sohbetle geçirecek bir öğretmen seç.',
  travel: 'Günlük kalıplar ve dinleme pratiği öncelikli olsun.',
  school: 'Okuldaki konuları düzenli tekrar eden bir öğretmen seç.',
};

type Screen = 'start' | 'goal' | 'question' | 'result';

export default function LevelTest() {
  const t = useT();
  const insets = useSafeAreaInsets();
  useLightStatusBar();
  const [screen, setScreen] = useState<Screen>('start');
  const [goal, setGoal] = useState<Goal | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);
  const [left, setLeft] = useState(QUESTION_SECONDS);
  const [result, setResult] = useState<LevelTestResult | null>(null);
  const [saved, setSaved] = useState<boolean | null>(null);
  const answers = useRef<(string | null)[]>([]);
  const startedAt = useRef(0);
  const busy = useRef(false);

  const inTest = screen === 'question';

  async function leaveTest() {
    const ok = await confirmAsync(t('Testten çık'), t('Testten çıkmak istiyor musun? Cevapların kaydedilmez.'), t('Çık'), true);
    if (ok) router.back();
  }

  // Android's back button mid-test asks first, as the cross does
  useFocusEffect(
    useCallback(() => {
      if (!inTest) return;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        leaveTest();
        return true;
      });
      return () => sub.remove();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [inTest])
  );

  async function pickGoal(g: Goal | null) {
    const seen = await getSeenQuestions();
    answers.current = [];
    busy.current = false;
    setGoal(g);
    setQuestions(drawLevelTest(g, seen));
    setIndex(0);
    setPicked(null);
    setResult(null);
    setSaved(null);
    startedAt.current = Date.now();
    setScreen('question');
  }

  function finish(qs: Question[]) {
    const r = scoreLevelTest(qs, answers.current);
    setResult(r);
    setScreen('result');
    rememberQuestions(qs.map((q) => q.id));
    saveLevelTestResult(r, goal, (Date.now() - startedAt.current) / 1000).then(setSaved);
  }

  // the card's answer: the picked option lights up, the card flies off
  const fly = useRef(new Animated.Value(0)).current;
  const rise = useRef(new Animated.Value(1)).current;
  const answerRef = useRef<(k: number | null) => void>(() => {});
  answerRef.current = (k) => {
    if (busy.current || screen !== 'question') return;
    busy.current = true;
    const q = questions[index];
    answers.current[index] = k == null ? null : q.options[k];
    setPicked(k);
    const next = () => {
      busy.current = false;
      if (index + 1 >= questions.length) {
        finish(questions);
        return;
      }
      fly.setValue(0);
      setPicked(null);
      setIndex(index + 1);
      if (motionReduced()) rise.setValue(1);
      else {
        rise.setValue(0);
        Animated.timing(rise, { toValue: 1, duration: 360, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start();
      }
    };
    if (motionReduced()) {
      setTimeout(next, 120);
      return;
    }
    setTimeout(() => {
      Animated.timing(fly, { toValue: 1, duration: 300, easing: Easing.in(Easing.quad), useNativeDriver: NATIVE }).start(next);
    }, 220);
  };

  // a minute per question, counted from the clock (the phone locked for a
  // while still counts); at 0:00 the question goes as unanswered
  useEffect(() => {
    if (screen !== 'question') return;
    const from = Date.now();
    setLeft(QUESTION_SECONDS);
    const id = setInterval(() => {
      const l = Math.max(0, QUESTION_SECONDS - Math.floor((Date.now() - from) / 1000));
      setLeft(l);
      if (l === 0) {
        clearInterval(id);
        answerRef.current(null);
      }
    }, 250);
    return () => clearInterval(id);
  }, [screen, index]);

  return (
    <View style={[styles.screen, { paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, 12) }]}>
      {/* no swipe back mid-test: the cross asks first */}
      <Stack.Screen options={{ gestureEnabled: !inTest }} />
      <View style={styles.bar}>
        <Pressable
          onPress={() => (inTest ? leaveTest() : screen === 'goal' ? setScreen('start') : router.back())}
          style={styles.roundBtn}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={inTest ? t('Testten çık') : t('Geri')}
        >
          <Ionicons name={inTest || screen === 'result' ? 'close' : 'chevron-back'} size={21} color="#fff" />
        </Pressable>
      </View>

      {screen === 'start' && <StartDeck onBegin={() => setScreen('goal')} />}
      {screen === 'goal' && <GoalPick onPick={pickGoal} />}
      {screen === 'question' && questions[index] && (
        <QuestionDeck
          question={questions[index]}
          index={index}
          total={questions.length}
          left={left}
          picked={picked}
          fly={fly}
          rise={rise}
          onAnswer={(k) => answerRef.current(k)}
        />
      )}
      {screen === 'result' && result && <Result result={result} goal={goal} saved={saved} onRetake={() => setScreen('goal')} />}
    </View>
  );
}

/* ---------------------------------------------------------------- start */

function StartDeck({ onBegin }: { onBegin: () => void }) {
  const t = useT();
  const { height } = useWindowDimensions();
  const fanH = Math.max(200, Math.min(290, height * 0.34));
  const wobble = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (motionReduced()) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(wobble, { toValue: 1, duration: 1500, easing: Easing.inOut(Easing.sin), useNativeDriver: NATIVE }),
        Animated.timing(wobble, { toValue: 0, duration: 1500, easing: Easing.inOut(Easing.sin), useNativeDriver: NATIVE }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [wobble]);

  const cardH = fanH - 40;
  const cardW = Math.round(cardH * 0.76);
  const card = (level: string, name: string, tone: string) => (
    <>
      <Text style={styles.fanSmall}>{t('SEVİYE')}</Text>
      <Text style={[styles.fanBig, { fontSize: cardH * 0.21 }]} maxFontSizeMultiplier={1}>
        {level}
      </Text>
      <Text style={[styles.fanSmall, { color: tone }]}>{name}</Text>
    </>
  );
  return (
    <View style={styles.fill}>
      <View style={[styles.fan, { height: fanH }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={[styles.fanCard, { width: cardW, height: cardH, marginLeft: -cardW / 2, backgroundColor: '#d9e6e4', transform: [{ rotate: '-14deg' }, { translateX: -34 }] }]}>
          {card('A2', t('TEMEL'), PETROL)}
        </View>
        <View style={[styles.fanCard, { width: cardW, height: cardH, marginLeft: -cardW / 2, backgroundColor: '#e7eeec', transform: [{ rotate: '-4deg' }, { translateX: -8 }] }]}>
          {card('C1', t('İLERİ'), PETROL)}
        </View>
        <Animated.View
          style={[
            styles.fanCard,
            {
              width: cardW,
              height: cardH,
              marginLeft: -cardW / 2,
              transform: [
                { rotate: wobble.interpolate({ inputRange: [0, 1], outputRange: ['7deg', '9deg'] }) },
                { translateX: wobble.interpolate({ inputRange: [0, 1], outputRange: [22, 26] }) },
                { translateY: wobble.interpolate({ inputRange: [0, 1], outputRange: [0, -6] }) },
              ],
            },
          ]}
        >
          {card('B1?', t('SEN HANGİSİSİN'), colors.red)}
        </Animated.View>
      </View>
      <Text style={styles.startTitle} accessibilityRole="header">
        {t('{0} kart.', QUESTION_COUNT)}
        {'\n'}
        {t('Tek seviye.')}
      </Text>
      <Text style={styles.startSub}>{t('Her kartta bir soru, 60 saniye. Bilmediğini geç; tahmin sonucu bozar.')}</Text>
      <View style={styles.fill} />
      <Pressable onPress={onBegin} style={({ pressed }) => [styles.creamBtn, styles.startBtn, pressed && styles.pressed]} accessibilityRole="button">
        <Text style={styles.creamBtnText}>{t('Desteyi aç')}</Text>
      </Pressable>
    </View>
  );
}

/* ---------------------------------------------------------------- goal */

function GoalPick({ onPick }: { onPick: (g: Goal | null) => void }) {
  const t = useT();
  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.goalWrap} showsVerticalScrollIndicator={false}>
      <Text style={styles.goalTitle} accessibilityRole="header">
        {t('Deste ne için?')}
      </Text>
      <Text style={styles.goalSub}>{t('Sorular da sonuçtaki önerin de hedefine göre hazırlanır.')}</Text>
      <View style={styles.goalGrid}>
        {GOALS.map(([g, label, icon]) => (
          <Pressable key={g} onPress={() => onPick(g)} style={({ pressed }) => [styles.goalTile, pressed && styles.goalPressed]} accessibilityRole="button">
            <View style={styles.goalIcon}>
              <Ionicons name={icon} size={19} color={CREAM} />
            </View>
            <Text style={styles.goalText} maxFontSizeMultiplier={1.3}>
              {t(label)}
            </Text>
          </Pressable>
        ))}
      </View>
      <Pressable onPress={() => onPick(null)} style={styles.mixed} hitSlop={8} accessibilityRole="button">
        <Text style={styles.link}>{t('Karışık deste')}</Text>
      </Pressable>
    </ScrollView>
  );
}

/* ---------------------------------------------------------------- question */

const RING = 46;
const R = 19;
const CIRC = 2 * Math.PI * R;

function QuestionDeck({
  question: q,
  index,
  total,
  left,
  picked,
  fly,
  rise,
  onAnswer,
}: {
  question: Question;
  index: number;
  total: number;
  left: number;
  picked: number | null;
  fly: Animated.Value;
  rise: Animated.Value;
  onAnswer: (k: number | null) => void;
}) {
  const t = useT();
  const { width } = useWindowDimensions();
  const low = left <= 10;
  // long answers go one under the other instead of two by two
  const oneColumn = q.options.some((o) => o.length > 24);
  const remaining = total - index - 1;
  const promptSize = q.passage ? 18 : q.prompt.length > 70 ? 19 : 22;

  return (
    <View style={styles.fill}>
      <View style={styles.deck}>
        {remaining > 1 && <View style={[styles.backCard, styles.backCard2]} />}
        {remaining > 0 && <View style={styles.backCard} />}
        <Animated.View
          style={[
            styles.card,
            {
              opacity: Animated.multiply(
                fly.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
                rise.interpolate({ inputRange: [0, 1], outputRange: [0.6, 1] })
              ),
              transform: [
                { translateX: fly.interpolate({ inputRange: [0, 1], outputRange: [0, -width * 1.3] }) },
                { rotate: fly.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '-18deg'] }) },
                { translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }) },
                { scale: rise.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) },
              ],
            },
          ]}
        >
          <View style={styles.cardTop}>
            <Text style={styles.count} maxFontSizeMultiplier={1.3}>
              {t('Kart {0}', index + 1)} <Text style={styles.countOf}>/ {total}</Text>
            </Text>
            <View
              style={styles.ring}
              accessible
              accessibilityRole="timer"
              accessibilityLabel={t('{0} saniye kaldı', left)}
            >
              <Svg width={RING} height={RING} style={styles.ringSvg}>
                <Circle cx={RING / 2} cy={RING / 2} r={R} stroke={colors.petrolSoft} strokeWidth={4} fill="none" />
                <Circle
                  cx={RING / 2}
                  cy={RING / 2}
                  r={R}
                  stroke={low ? colors.error : PETROL}
                  strokeWidth={4}
                  fill="none"
                  strokeLinecap="round"
                  strokeDasharray={`${CIRC} ${CIRC}`}
                  strokeDashoffset={CIRC * (1 - left / QUESTION_SECONDS)}
                />
              </Svg>
              <Text style={[styles.ringText, low && { color: colors.error }]} maxFontSizeMultiplier={1}>
                {left}
              </Text>
            </View>
          </View>

          <ScrollView style={styles.fill} contentContainerStyle={styles.cardBody} showsVerticalScrollIndicator={false}>
            <View style={styles.skill}>
              <Text style={styles.skillText} maxFontSizeMultiplier={1.3}>
                {t(SKILL[q.skill])}
              </Text>
            </View>
            {!!q.passage && <Text style={styles.passage}>{q.passage}</Text>}
            <Text style={[styles.prompt, { fontSize: promptSize, lineHeight: Math.round(promptSize * 1.3) }]}>{q.prompt}</Text>
          </ScrollView>

          <View style={[styles.options, oneColumn && styles.optionsOne]}>
            {q.options.map((o, k) => {
              const on = picked === k;
              return (
                <Pressable
                  key={`${q.id}-${k}`}
                  onPress={() => onAnswer(k)}
                  disabled={picked !== null}
                  style={({ pressed }) => [styles.option, oneColumn && styles.optionOne, on && styles.optionOn, pressed && !on && styles.optionPressed]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                >
                  <Text style={[styles.optionText, on && styles.optionTextOn]} maxFontSizeMultiplier={1.3}>
                    {o}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Animated.View>
      </View>

      <View style={styles.under}>
        <Text style={styles.underText}>{remaining ? t('{0} kart kaldı', remaining) : t('Son kart')}</Text>
        <Pressable onPress={() => onAnswer(null)} disabled={picked !== null} hitSlop={10} accessibilityRole="button">
          <Text style={styles.link}>{t('Bilmiyorum, geç')}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/* ---------------------------------------------------------------- result */

function Result({
  result: r,
  goal,
  saved,
  onRetake,
}: {
  result: LevelTestResult;
  goal: Goal | null;
  saved: boolean | null;
  onRetake: () => void;
}) {
  const t = useT();
  const cardRef = useRef<ViewInstance>(null);
  const flip = useRef(new Animated.Value(motionReduced() ? 1 : 0)).current;
  const bars = useRef(new Animated.Value(motionReduced() ? 1 : 0)).current;
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    if (motionReduced()) return;
    Animated.sequence([
      Animated.spring(flip, { toValue: 1, friction: 7, tension: 40, useNativeDriver: NATIVE }),
      Animated.timing(bars, { toValue: 1, duration: 700, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }),
    ]).start();
  }, [flip, bars]);

  const line = r.next ? t('{0} · bir sonraki hedef {1}', t(NAME[r.level]), r.next) : t('{0} · en üst seviye', t(NAME[r.level]));
  const plan = useMemo(() => {
    if (!r.next) return t('Haftada 1–2 ders ile pratiği sürdür ve kendi alanında derinleş. İlk derste öğretmenin konuşmanı da değerlendirir.');
    return [t('Haftada 2 ders · önce {0}.', t(FOCUS[weakestSkill(r.skills)])), goal ? t(ADVICE[goal]) : null, t('İlk derste öğretmenin konuşmanı da değerlendirir.')]
      .filter(Boolean)
      .join(' ');
  }, [r, goal, t]);

  async function share() {
    if (sharing) return;
    setSharing(true);
    const text = t('İngilizce seviyem: {0} ({1}). Sen de dene → armus.com.tr/seviye-testi', r.level, t(NAME[r.level]));
    try {
      // the level card as a picture; a phone that can't (or the web) shares the line
      if (Platform.OS !== 'web' && cardRef.current && (await Sharing.isAvailableAsync())) {
        const uri = await captureRef(cardRef as Parameters<typeof captureRef>[0], { format: 'png', quality: 1, result: 'tmpfile' });
        await Sharing.shareAsync(uri, { mimeType: 'image/png', dialogTitle: t('Seviye kartını paylaş'), UTI: 'public.png' });
      } else {
        await Share.share({ message: text });
      }
    } catch {
      await Share.share({ message: text }).catch(() => {});
    } finally {
      setSharing(false);
    }
  }

  return (
    <ScrollView style={styles.fill} contentContainerStyle={styles.resultWrap} showsVerticalScrollIndicator={false}>
      <Animated.View
        style={[
          styles.levelCardWrap,
          {
            transform: [
              { perspective: 1200 },
              { rotateY: flip.interpolate({ inputRange: [0, 1], outputRange: ['180deg', '0deg'] }) },
              { scale: flip.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] }) },
            ],
          },
        ]}
      >
        <View ref={cardRef} collapsable={false} style={styles.levelCard}>
          <View style={styles.levelTop}>
            <Text style={styles.levelTag}>ARMUS</Text>
            <Text style={styles.levelTag}>{t('SEVİYE KARTI')}</Text>
          </View>
          <Text style={styles.levelBig} maxFontSizeMultiplier={1} accessibilityLabel={t('Seviyen: {0}', r.level)}>
            {r.level}
          </Text>
          <Text style={styles.levelLine}>{line}</Text>
          <View style={styles.stats}>
            {(['grammar', 'vocabulary', 'reading'] as Skill[]).map((s) => (
              <View key={s} style={styles.stat} accessible accessibilityLabel={`${t(SKILL[s])} %${r.skills[s]}`}>
                <Text style={styles.statName} maxFontSizeMultiplier={1.2}>
                  {t(SKILL[s])}
                </Text>
                <View style={styles.statTrack}>
                  <Animated.View style={[styles.statFill, { width: `${Math.max(3, r.skills[s])}%`, transform: [{ scaleX: bars }] }]} />
                </View>
                <Text style={styles.statPct} maxFontSizeMultiplier={1.2}>
                  %{r.skills[s]}
                </Text>
              </View>
            ))}
          </View>
          <Text style={styles.levelUrl}>{t('Sen de dene → armus.com.tr/seviye-testi')}</Text>
        </View>
      </Animated.View>

      <Text style={styles.desc}>{t(DESC[r.level])}</Text>
      <Text style={styles.plan}>
        <Text style={styles.planTitle}>{r.next ? t('Sıradaki adım: {0}', r.next) : t('Seviyeni koru')}. </Text>
        {plan}
      </Text>

      <View style={styles.row}>
        <Pressable
          onPress={() => router.dismissTo({ pathname: '/(tabs)', params: { level: levelBand(r.level) } })}
          style={({ pressed }) => [styles.creamBtn, styles.flex1, pressed && styles.pressed]}
          accessibilityRole="button"
        >
          <Text style={styles.creamBtnText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
            {t('Sana uygun öğretmeni seç')}
          </Text>
        </Pressable>
        <Pressable
          onPress={share}
          disabled={sharing}
          style={({ pressed }) => [styles.outlineBtn, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={t('Paylaş')}
        >
          <Ionicons name="share-outline" size={21} color="#fff" />
        </Pressable>
      </View>

      {saved !== null && (
        <Text style={styles.fine}>{saved ? t('Sonucun hesabına kaydedildi.') : t('Sonucun kaydedilemedi, ama yukarıda duruyor.')}</Text>
      )}
      <Text style={styles.fine}>
        {t('Bu test hızlı bir ön değerlendirmedir; konuşma ve dinlemeyi ölçmez. İlk derste öğretmenin seviyeni seninle birlikte netleştirir.')}
      </Text>
      <Pressable onPress={onRetake} style={styles.retake} hitSlop={8} accessibilityRole="button">
        <Text style={styles.link}>{t('Yeni deste çek')}</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: PETROL },
  fill: { flex: 1 },
  flex1: { flex: 1 },
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingTop: 6, paddingBottom: 6 },
  roundBtn: { width: 40, height: 40, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.14)', alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.88 },
  link: { fontFamily: fonts.bodyBold, fontSize: 14, color: CREAM, textDecorationLine: 'underline' },

  // start
  fan: { position: 'relative', marginTop: 4 },
  fanCard: {
    position: 'absolute',
    left: '50%',
    top: 20,
    borderRadius: 8,
    backgroundColor: CREAM,
    padding: 16,
    justifyContent: 'space-between',
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 14 },
    elevation: 8,
  },
  fanSmall: { fontFamily: fonts.bodyExtraBold, fontSize: 11, letterSpacing: 1, color: PETROL, opacity: 0.75 },
  fanBig: { fontFamily: fonts.display, color: PETROL, letterSpacing: -2 },
  startTitle: { fontFamily: fonts.display, fontSize: 27, lineHeight: 33, color: '#fff', textAlign: 'center', letterSpacing: -0.8, marginTop: 14, marginHorizontal: 24 },
  startSub: { fontFamily: fonts.body, fontSize: 14, lineHeight: 21, color: 'rgba(255,255,255,0.78)', textAlign: 'center', marginTop: 10, marginHorizontal: 30 },
  startBtn: { marginHorizontal: 20, marginBottom: 12 },
  creamBtn: { height: 54, borderRadius: 10, backgroundColor: CREAM, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18 },
  creamBtnText: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: PETROL },

  // goal
  goalWrap: { paddingHorizontal: 18, paddingBottom: 24 },
  goalTitle: { fontFamily: fonts.display, fontSize: 23, color: '#fff', letterSpacing: -0.5, marginTop: 4, marginHorizontal: 2 },
  goalSub: { fontFamily: fonts.body, fontSize: 13.5, lineHeight: 19, color: 'rgba(255,255,255,0.75)', marginTop: 6, marginBottom: 16, marginHorizontal: 2 },
  goalGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  goalTile: {
    flexBasis: '47%',
    flexGrow: 1,
    minHeight: 112,
    borderRadius: 8,
    backgroundColor: CREAM,
    padding: 14,
    justifyContent: 'space-between',
    gap: 10,
  },
  goalPressed: { transform: [{ scale: 0.97 }] },
  goalIcon: { width: 38, height: 38, borderRadius: 6, backgroundColor: PETROL, alignItems: 'center', justifyContent: 'center' },
  goalText: { fontFamily: fonts.bodyExtraBold, fontSize: 15, lineHeight: 19, color: PETROL },
  mixed: { alignSelf: 'center', marginTop: 18 },

  // question
  // the cards still in the deck peek out under the one in front
  deck: { flex: 1, marginHorizontal: 18, marginTop: 6, marginBottom: 30 },
  backCard: { position: 'absolute', top: 12, left: 14, right: 14, bottom: -11, borderRadius: 10, backgroundColor: CREAM, opacity: 0.4 },
  backCard2: { top: 24, left: 28, right: 28, bottom: -22, opacity: 0.2 },
  card: {
    flex: 1,
    borderRadius: 10,
    backgroundColor: '#ffffff',
    padding: 18,
    gap: 12,
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 14 },
    elevation: 10,
  },
  cardTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  count: { fontFamily: fonts.bodyExtraBold, fontSize: 13.5, color: PETROL },
  countOf: { fontFamily: fonts.bodyBold, color: colors.faint },
  ring: { width: RING, height: RING, alignItems: 'center', justifyContent: 'center' },
  ringSvg: { position: 'absolute', transform: [{ rotate: '-90deg' }] },
  ringText: { fontFamily: fonts.bodyExtraBold, fontSize: 13, color: INK, fontVariant: ['tabular-nums'] },
  cardBody: { gap: 12, flexGrow: 1, justifyContent: 'center' },
  skill: { alignSelf: 'flex-start', height: 26, paddingHorizontal: 11, borderRadius: 6, backgroundColor: colors.petrolSoft, justifyContent: 'center' },
  skillText: { fontFamily: fonts.bodyExtraBold, fontSize: 12, color: PETROL },
  passage: { fontFamily: fonts.body, fontSize: 14, lineHeight: 21, color: '#3a3a3e', borderLeftWidth: 3, borderLeftColor: PETROL, paddingLeft: 12, paddingVertical: 2 },
  prompt: { fontFamily: fonts.tightBold, color: INK },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  optionsOne: { flexDirection: 'column' },
  option: { flexBasis: '47%', flexGrow: 1, minHeight: 54, borderRadius: 8, backgroundColor: CREAM, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10, paddingVertical: 8 },
  optionOne: { flexBasis: 'auto', alignItems: 'flex-start', paddingHorizontal: 16 },
  optionOn: { backgroundColor: PETROL },
  optionPressed: { backgroundColor: '#e8e3d6' },
  optionText: { fontFamily: fonts.bodyBold, fontSize: 15, color: INK, textAlign: 'center' },
  optionTextOn: { color: '#ffffff' },
  under: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 24, paddingTop: 10, paddingBottom: 8 },
  underText: { fontFamily: fonts.bodyBold, fontSize: 13, color: 'rgba(255,255,255,0.7)' },

  // result
  resultWrap: { paddingHorizontal: 22, paddingBottom: 24, gap: 12 },
  // the turning side hides its back, so the card shows only once it faces you
  levelCardWrap: { marginTop: 4, marginHorizontal: 4, backfaceVisibility: 'hidden' },
  levelCard: {
    borderRadius: 10,
    backgroundColor: CREAM,
    padding: 18,
    minHeight: 320,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.7)',
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 18 },
    elevation: 12,
  },
  levelTop: { flexDirection: 'row', justifyContent: 'space-between' },
  levelTag: { fontFamily: fonts.bodyExtraBold, fontSize: 11, letterSpacing: 1.2, color: PETROL, opacity: 0.75 },
  levelBig: { fontFamily: fonts.display, fontSize: 100, lineHeight: 112, letterSpacing: -6, color: PETROL, marginTop: 12 },
  levelLine: { fontFamily: fonts.bodyBold, fontSize: 15, color: PETROL },
  stats: { marginTop: 22, gap: 8 },
  stat: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  statName: { width: 82, fontFamily: fonts.bodyBold, fontSize: 12, color: PETROL },
  statTrack: { flex: 1, height: 7, borderRadius: 4, backgroundColor: 'rgba(31,95,91,0.15)', overflow: 'hidden' },
  statFill: { height: '100%', borderRadius: 4, backgroundColor: PETROL, transformOrigin: 'left' },
  statPct: { width: 40, textAlign: 'right', fontFamily: fonts.bodyExtraBold, fontSize: 12, color: PETROL, fontVariant: ['tabular-nums'] },
  levelUrl: { marginTop: 16, fontFamily: fonts.bodySemibold, fontSize: 11.5, color: PETROL, opacity: 0.6 },
  desc: { fontFamily: fonts.body, fontSize: 14, lineHeight: 21, color: 'rgba(255,255,255,0.88)', marginTop: 6 },
  plan: { fontFamily: fonts.body, fontSize: 14, lineHeight: 21, color: 'rgba(255,255,255,0.88)' },
  planTitle: { fontFamily: fonts.bodyExtraBold, color: '#ffffff' },
  row: { flexDirection: 'row', gap: 8, marginTop: 4 },
  // share is the round button beside it, so the main one keeps its words
  outlineBtn: {
    width: 54,
    height: 54,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.4)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  fine: { fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: 'rgba(255,255,255,0.65)', textAlign: 'center' },
  retake: { alignSelf: 'center', marginTop: 4 },
});
