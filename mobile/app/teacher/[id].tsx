import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { ScrollBand } from '../../components/Band';
import { TeacherPhoto } from '../../components/TeacherCard';
import TeacherReportSheet from '../../components/TeacherReportSheet';
import TeacherVideo from '../../components/TeacherVideo';
import { useAuth } from '../../lib/auth';
import { amIBlockedBy } from '../../lib/blocks';
import { DAY_NAMES, MONTH_NAMES, getTeacherBusyTimes, localDateKey, slotsForDate, todayIn, zonedTimeToUtc, type BusyTime } from '../../lib/bookings';
import { hasTakenTrialWith } from '../../lib/credits';
import { notify } from '../../lib/dialogs';
import { shortDisplayName } from '../../lib/displayName';
import { isFavorite as checkIsFavorite, setFavorite } from '../../lib/favorites';
import { getOrCreateConversation } from '../../lib/messages';
import { loadMarketplaceTeacher } from '../../lib/teachers';
import type { Teacher } from '../../lib/teachers-data';
import { colors, fonts, radius } from '../../lib/theme';
import { useT } from '../../lib/i18n';

type IconName = keyof typeof Ionicons.glyphMap;
type Tab = 'about' | 'times' | 'reviews';

export default function TeacherDetail() {
  const t = useT();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile } = useAuth();
  const insets = useSafeAreaInsets();
  const [teacher, setTeacher] = useState<Teacher | null>(null);
  const [loading, setLoading] = useState(true);
  // couldn't load (no connection) - not the same as "no such teacher"
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [messaging, setMessaging] = useState(false);
  const [isFav, setIsFav] = useState(false);
  // the red band reaches just past the photo and the name
  const [headBottom, setHeadBottom] = useState(140);
  // one trial per teacher (migration_110.sql) - after it, regular lessons
  const [trialTaken, setTrialTaken] = useState(false);
  const [tab, setTab] = useState<Tab>('about');
  const [reportOpen, setReportOpen] = useState(false);
  // the intro video wouldn't play (a deleted file, a format the phone can't
  // play): the big photo again
  const [videoFailed, setVideoFailed] = useState(false);
  const [busyTimes, setBusyTimes] = useState<BusyTime[]>([]);

  useEffect(() => {
    checkIsFavorite(id).then(setIsFav);
  }, [id]);

  // re-read whenever the page comes back into view: after booking the
  // trial (booking -> package offer -> back here) it still offered one
  useFocusEffect(
    useCallback(() => {
      if (!profile || profile.role !== 'student') return;
      let active = true;
      hasTakenTrialWith(profile.id, id).then((taken) => {
        if (active) setTrialTaken(taken);
      });
      return () => {
        active = false;
      };
    }, [profile?.id, profile?.role, id])
  );

  function book(type: 'trial' | 'lesson', date?: string) {
    if (!teacher) return;
    if (!profile) {
      // back to this teacher once signed in
      router.push({ pathname: '/(auth)/login', params: { next: `/teacher/${id}` } });
      return;
    }
    router.push({ pathname: '/booking/[id]', params: date ? { id: teacher.id, type, date } : { id: teacher.id, type } });
  }

  // bumped each time the page comes back into view (from the booking
  // screen, a chat): the open times are worked out again then - a time just
  // booked, or one that has passed meanwhile, used to stay listed as open
  const [focusCount, setFocusCount] = useState(0);
  useFocusEffect(
    useCallback(() => {
      setFocusCount((n) => n + 1);
    }, [])
  );

  // the "Saatler" tab: open times for each of the next 7 days, read the
  // same way the booking screen reads them (taken and past times excluded)
  useEffect(() => {
    if (tab !== 'times' || !teacher) return;
    let active = true;
    getTeacherBusyTimes(teacher.id).then((busy) => {
      if (active) setBusyTimes(busy);
    });
    return () => {
      active = false;
    };
  }, [tab, teacher, focusCount]);

  // the days start on the teacher's own today, like the booking screen's
  // (lesson dates are the teacher's calendar dates), so a day picked here
  // is one the booking screen offers too
  const week = useMemo(() => {
    if (!teacher) return [];
    const now = Date.now();
    const today = todayIn(teacher.timezone);
    return Array.from({ length: 7 }, (_, i) => {
      const date = new Date(today);
      date.setDate(today.getDate() + i);
      const key = localDateKey(date);
      const open = slotsForDate(teacher, key, date.getDay(), busyTimes).filter(
        (slot) => slot.available && zonedTimeToUtc(key, slot.time, teacher.timezone).getTime() > now
      );
      return { key, dayName: DAY_NAMES[date.getDay()], dayNum: date.getDate(), open: open.length };
    });
    // focusCount: "now" and "today" read again on coming back; t: the day
    // names follow a language change
  }, [teacher, busyTimes, focusCount, t]);

  // the heart changes at once and storage gets the state it shows (like
  // Keşfet): a quick second tap read the same stored list before the first
  // had saved it, so both "added" the teacher and the heart stayed on
  function handleToggleFavorite() {
    const on = !isFav;
    setIsFav(on);
    setFavorite(id, on);
  }

  // set at once: `messaging` only disables the button after a redraw, and a
  // quick second tap opened the chat twice
  const messagingRef = useRef(false);
  async function handleMessage() {
    if (!teacher || messagingRef.current) return;
    if (!profile) {
      router.push({ pathname: '/(auth)/login', params: { next: `/teacher/${id}` } });
      return;
    }
    messagingRef.current = true;
    setMessaging(true);
    const conversation = await getOrCreateConversation(profile.id, profile.role, teacher.id);
    // a teacher who blocked this student refuses a new conversation
    // (is_pair_blocked) - say that, not "try again", which can never work
    const blocked = !conversation && profile.role === 'student' && (await amIBlockedBy(teacher.id));
    messagingRef.current = false;
    setMessaging(false);
    if (!conversation) {
      // the tap used to do nothing at all
      notify(
        blocked
          ? t("Bu öğretmen seni engelledi. Artık ona mesaj gönderemez ya da onunla yeni bir ders rezervasyonu yapamazsın.")
          : t("Sohbet başlatılamadı. Lütfen tekrar dene.")
      );
      return;
    }
    router.push({
      pathname: '/chat/[id]',
      params: { id: conversation.id, otherName: shortDisplayName(teacher.name), otherPhoto: teacher.photo ?? '' },
    });
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(false);
    loadMarketplaceTeacher(id).then((result) => {
      if (active) {
        setTeacher(result === 'error' ? null : result);
        setLoadError(result === 'error');
        setLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [id, reloadKey]);

  // opened straight from a link (nothing under it in the stack): back goes
  // home - router.back() alone did nothing there, and with no dock on this
  // page that left no way out
  function goBack() {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }

  if (loading || !teacher) {
    return (
      <SafeAreaView style={styles.screen}>
        <View style={styles.plainTop}>
          <Pressable onPress={goBack} style={styles.plainBackBtn} hitSlop={6} accessibilityLabel={t("Geri")}>
            <Ionicons name="chevron-back" size={20} color={colors.ink} />
          </Pressable>
        </View>
        {loading ? (
          <View style={[styles.screen, styles.centered]}>
            <ActivityIndicator color={colors.ink} />
          </View>
        ) : (
          <>
            <Text style={styles.notFound}>
              {loadError ? t("Öğretmen yüklenemedi. İnternet bağlantını kontrol edip tekrar dene.") : t("Öğretmen bulunamadı.")}
            </Text>
            {loadError && (
              <Pressable onPress={() => setReloadKey((k) => k + 1)} hitSlop={8} style={styles.retryBtn}>
                <Text style={styles.retryText}>{t("Tekrar dene")}</Text>
              </Pressable>
            )}
          </>
        )}
      </SafeAreaView>
    );
  }

  const reviewsLabel = teacher.reviewCount > 0 ? t("{0} yorum", teacher.reviewCount) : teacher.reviews.length > 0 ? t("{0} yorum", teacher.reviews.length) : null;
  type Fact = { icon: IconName; value: string; label: string };
  const facts = ([
    { icon: 'calendar-outline', value: teacher.completedLessons, label: t("tamamlanan ders") },
    { icon: 'people-outline', value: String(teacher.students), label: t("öğrenci") },
    { icon: 'chatbubble-outline', value: shortLanguages(teacher.languages), label: t("diller") },
    { icon: 'star-outline', value: teacher.levelRange.replace(/\s*[–-]\s*/, '–'), label: t("seviye") },
  ] as Fact[]).filter((f) => f.value && f.value !== '0');
  // teacher.html: messaging and the complaint button are for students (a
  // guest is sent to sign in first), never on a demo teacher
  const showMessage = !!teacher.isRegistered && (!profile || profile.role === 'student');
  const showReport = !!teacher.isRegistered && profile?.role === 'student';

  return (
    <SafeAreaView style={styles.safeRed} edges={['top']}>
      <ScrollView style={styles.list} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <ScrollBand height={headBottom - 4} fade={72} />
        <View style={styles.topBar}>
          <Pressable onPress={goBack} style={styles.roundBtn} accessibilityLabel={t("Geri")}>
            <Ionicons name="chevron-back" size={20} color={colors.onRed} />
          </Pressable>
          <Pressable
            onPress={handleToggleFavorite}
            style={[styles.roundBtn, isFav && styles.roundBtnOn]}
            accessibilityLabel={isFav ? t("Favorilerden çıkar") : t("Favorilere ekle")}
          >
            <Ionicons name={isFav ? 'heart' : 'heart-outline'} size={19} color={isFav ? colors.red : colors.onRed} />
          </Pressable>
        </View>

        <View style={styles.head} onLayout={(e) => setHeadBottom(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
          <TeacherPhoto teacher={teacher} style={styles.avatar} initialsSize={24} />
          <View style={styles.headText}>
            <Text style={styles.name} numberOfLines={1}>
              {shortDisplayName(teacher.name)}
            </Text>
            <Text style={styles.role} numberOfLines={2}>
              {t(teacher.role)}
            </Text>
            <View style={styles.pill}>
              <Text style={styles.pillText}>
                {teacher.rating ? `★ ${teacher.rating.toFixed(1)}` : t("Yeni öğretmen")}
                {reviewsLabel ? ` · ${reviewsLabel}` : ''}
              </Text>
            </View>
          </View>
        </View>

        <View style={styles.tabs}>
          {(
            [
              ['about', t("Hakkında")],
              ['times', t("Saatler")],
              ['reviews', t("Yorumlar")],
            ] as [Tab, string][]
          ).map(([key, label]) => (
            <Pressable key={key} onPress={() => setTab(key)} style={[styles.tab, tab === key && styles.tabOn]}>
              <Text style={[styles.tabText, tab === key && styles.tabTextOn]}>{label}</Text>
            </Pressable>
          ))}
        </View>

        {tab === 'about' && (
          <>
            {/* the intro video when the teacher has one (like the website), else the big photo */}
            {teacher.video && /^https:\/\//i.test(teacher.video) && !videoFailed ? (
              <TeacherVideo
                uri={teacher.video}
                style={styles.mediaVideo}
                badge={teacher.availability ? t(teacher.availability) : undefined}
                onError={() => setVideoFailed(true)}
              />
            ) : (
              <View style={styles.media}>
                <TeacherPhoto teacher={teacher} style={StyleSheet.absoluteFill} initialsSize={48} />
                {!!teacher.availability && (
                  <View style={styles.mediaTag}>
                    <View style={styles.liveDot} />
                    <Text style={styles.mediaTagText}>{t(teacher.availability)}</Text>
                  </View>
                )}
              </View>
            )}

            <View style={styles.facts}>
              {facts.map((f) => (
                <View key={f.label} style={styles.fact}>
                  <Ionicons name={f.icon} size={18} color={colors.ink} />
                  <View style={{ flexShrink: 1 }}>
                    <Text style={styles.factValue} numberOfLines={1}>
                      {f.value}
                    </Text>
                    <Text style={styles.factLabel}>{f.label}</Text>
                  </View>
                </View>
              ))}
            </View>

            <Text style={styles.sectionTitle}>{t("Tanışalım")}</Text>
            {teacher.about.map((p, i) => (
              <Text key={i} style={styles.paragraph}>
                {p}
              </Text>
            ))}

            {teacher.specialties.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>{t("Uzmanlık alanları")}</Text>
                <View style={styles.tagRow}>
                  {teacher.specialties.map((sp) => (
                    <View key={sp} style={styles.tag}>
                      <Text style={styles.tagText}>{t(sp)}</Text>
                    </View>
                  ))}
                </View>
              </>
            )}
          </>
        )}

        {tab === 'times' && (
          <>
            <Text style={styles.hint}>{t("Önümüzdeki 7 gün. Bir güne dokun, o günün saatlerini seç.")}</Text>
            {week.map((d) => (
              <Pressable
                key={d.key}
                disabled={d.open === 0}
                onPress={() => book(trialTaken ? 'lesson' : 'trial', d.key)}
                style={({ pressed }) => [styles.dayRow, d.open === 0 && styles.dayRowOff, pressed && { opacity: 0.85 }]}
              >
                <View style={styles.dayBadge}>
                  <Text style={styles.dayBadgeName}>{d.dayName}</Text>
                  <Text style={styles.dayBadgeNum}>{d.dayNum}</Text>
                </View>
                <Text style={[styles.dayText, d.open === 0 && styles.dayTextOff]}>
                  {d.open === 0 ? t("Boş saat yok") : t("{0} boş saat", d.open)}
                </Text>
                {d.open > 0 && <Ionicons name="chevron-forward" size={18} color={colors.faint} />}
              </Pressable>
            ))}
          </>
        )}

        {tab === 'reviews' &&
          (teacher.reviews.length === 0 ? (
            <Text style={styles.hint}>{t("Henüz yorum yok. İlk dersten sonra öğrencilerin yorumları burada görünür.")}</Text>
          ) : (
            teacher.reviews.map((r, i) => (
              <View key={i} style={styles.review}>
                <View style={styles.reviewHeader}>
                  <View style={styles.reviewAvatar}>
                    <Text style={styles.reviewAvatarText}>{r.name.charAt(0)}</Text>
                  </View>
                  <View style={styles.reviewWho}>
                    <Text style={styles.reviewName} numberOfLines={1}>
                      {r.name}
                    </Text>
                    {!!r.date && <Text style={styles.reviewDate}>{formatReviewDate(r.date)}</Text>}
                  </View>
                  <Text style={styles.reviewStars}>{'★'.repeat(r.stars)}</Text>
                </View>
                {!!r.text && <Text style={styles.reviewText}>{r.text}</Text>}
              </View>
            ))
          ))}

        {!trialTaken && (
          <Pressable onPress={() => book('lesson')} hitSlop={8} style={styles.lessonLink}>
            <Text style={styles.lessonLinkText}>{t("Deneme dersi yerine normal ders rezerve et →")}</Text>
          </Pressable>
        )}

        {showReport && (
          <Pressable onPress={() => setReportOpen(true)} hitSlop={8} style={styles.reportLink}>
            <Ionicons name="flag-outline" size={13} color={colors.muted} />
            <Text style={styles.reportLinkText}>{t("Öğretmeni şikayet et")}</Text>
          </Pressable>
        )}
      </ScrollView>

      {showReport && profile && (
        <TeacherReportSheet
          visible={reportOpen}
          teacherId={teacher.id}
          teacherName={shortDisplayName(teacher.name)}
          reporterId={profile.id}
          onClose={() => setReportOpen(false)}
        />
      )}

      <View style={[styles.bar, { paddingBottom: Math.max(insets.bottom, 16) }]}>
        {showMessage && (
          <Pressable onPress={handleMessage} disabled={messaging} style={styles.msgBtn} accessibilityLabel={t("Mesaj gönder")}>
            {messaging ? <ActivityIndicator color={colors.ink} /> : <Ionicons name="chatbubble-outline" size={22} color={colors.ink} />}
          </Pressable>
        )}
        <Pressable
          onPress={() => book(trialTaken ? 'lesson' : 'trial')}
          style={({ pressed }) => [styles.cta, { opacity: pressed ? 0.88 : 1 }]}
        >
          <Text style={styles.ctaText}>
            {trialTaken ? t("Ders rezerve et") : t("Deneme dersi al")} · <Text style={styles.ctaPrice}>₺{teacher.price}</Text>
          </Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

// "12 Kas 2026" / "12 Nov 2026" - teacher.html's formatReviewDate, in the
// phone's own time zone (when the student wrote it)
function formatReviewDate(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getDate()} ${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`;
}

// "English / Türkçe" → "EN / TR" so it fits the fact tile. A real teacher's
// languages are typed on the application form, usually in Turkish
// ("Türkçe (Ana dil), İngilizce (C1)") - only the English names used to be
// known, so the tile read "TR / İngilizce", in English mode too.
function shortLanguages(languages: string) {
  const map: Record<string, string> = {
    english: 'EN', ingilizce: 'EN',
    türkçe: 'TR', turkce: 'TR', turkish: 'TR',
    deutsch: 'DE', german: 'DE', almanca: 'DE',
    español: 'ES', spanish: 'ES', ispanyolca: 'ES',
    français: 'FR', french: 'FR', fransizca: 'FR',
    italiano: 'IT', italian: 'IT', italyanca: 'IT',
    arabic: 'AR', arapça: 'AR', arapca: 'AR',
    русский: 'RU', russian: 'RU', rusça: 'RU', rusca: 'RU',
  };
  // Turkish İ/ı and plain I/i read as the same letter ("İngilizce", "INGILIZCE", "ingilizce")
  const key = (p: string) => p.replace(/[İIı]/g, 'i').toLowerCase();
  const parts = languages.split(/\s*[\/,]\s*/).map((p) => p.replace(/\s*\(.*?\)\s*/g, '').trim()).filter(Boolean);
  return [...new Set(parts.map((p) => map[key(p)] ?? p))].join(' / ');
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  // the status bar area is plain red; the scroll view paints the ground and carries the band
  safeRed: { flex: 1, backgroundColor: colors.red },
  list: { flex: 1, backgroundColor: colors.bg },
  centered: { alignItems: 'center', justifyContent: 'center' },
  content: { paddingHorizontal: 16, paddingBottom: 30 },
  notFound: { fontFamily: fonts.body, color: colors.muted, textAlign: 'center', marginTop: 40, paddingHorizontal: 28, lineHeight: 21 },
  plainTop: { paddingHorizontal: 16, marginTop: 6 },
  plainBackBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.panel2, alignItems: 'center', justifyContent: 'center' },
  retryBtn: { alignSelf: 'center', marginTop: 14 },
  retryText: { fontFamily: fonts.bodyBold, fontSize: 14, color: colors.goldText, textDecorationLine: 'underline' },
  topBar: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 6, marginBottom: 12 },
  // on the red band: see-through cream buttons, the name in cream
  roundBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(250,245,226,0.16)',
    borderWidth: 1,
    borderColor: 'rgba(250,245,226,0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  roundBtnOn: { backgroundColor: colors.cream, borderColor: colors.cream },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  avatar: { width: 72, height: 72, borderRadius: 22, borderWidth: 2, borderColor: colors.cream },
  headText: { flex: 1, minWidth: 0 },
  name: { fontFamily: fonts.displayBold, fontSize: 19, color: colors.onRed },
  role: { fontFamily: fonts.body, fontSize: 13.5, color: 'rgba(250,245,226,0.85)', marginTop: 2 },
  pill: { alignSelf: 'flex-start', backgroundColor: colors.cream, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 3, marginTop: 6 },
  pillText: { fontFamily: fonts.bodyBold, fontSize: 12, color: colors.red },
  tabs: { flexDirection: 'row', gap: 18, borderBottomWidth: 1, borderBottomColor: colors.border, marginTop: 26, marginBottom: 14 },
  tab: { paddingBottom: 10, borderBottomWidth: 3, borderBottomColor: 'transparent', marginBottom: -1 },
  tabOn: { borderBottomColor: colors.red },
  tabText: { fontFamily: fonts.bodyBold, fontSize: 14.5, color: colors.faint },
  tabTextOn: { color: colors.goldText },
  media: { height: 220, borderRadius: 20, overflow: 'hidden', backgroundColor: colors.panel2 },
  mediaVideo: { width: '100%', aspectRatio: 16 / 9, borderRadius: 20 },
  mediaTag: {
    position: 'absolute',
    left: 10,
    bottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(0,0,0,0.6)',
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#3ecf7a' },
  mediaTagText: { fontFamily: fonts.bodyBold, fontSize: 12, color: '#fff' },
  facts: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  fact: {
    width: '48.6%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    borderRadius: 14,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  factValue: { fontFamily: fonts.bodyExtraBold, fontSize: 15, color: colors.ink },
  factLabel: { fontFamily: fonts.bodyMedium, fontSize: 11.5, color: colors.faint },
  sectionTitle: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.ink, marginTop: 22, marginBottom: 8 },
  paragraph: { fontFamily: fonts.body, fontSize: 14.5, color: colors.muted, lineHeight: 22, marginBottom: 10 },
  tagRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  tag: { backgroundColor: colors.panel2, borderRadius: 10, paddingHorizontal: 11, paddingVertical: 7 },
  tagText: { fontFamily: fonts.bodyBold, fontSize: 13, color: colors.ink },
  hint: { fontFamily: fonts.bodyMedium, fontSize: 13, color: colors.faint, lineHeight: 19, marginBottom: 12 },
  dayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    borderRadius: 16,
    padding: 10,
    marginBottom: 8,
  },
  dayRowOff: { borderStyle: 'dashed', borderColor: colors.champagneDeep, backgroundColor: 'transparent' },
  dayBadge: { width: 44, alignItems: 'center', backgroundColor: colors.panel2, borderRadius: 12, paddingVertical: 5 },
  dayBadgeName: { fontFamily: fonts.bodySemibold, fontSize: 11, color: colors.faint },
  dayBadgeNum: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.ink },
  dayText: { flex: 1, fontFamily: fonts.bodyBold, fontSize: 14.5, color: colors.ink },
  dayTextOff: { color: colors.disabled, fontFamily: fonts.bodySemibold },
  review: { borderWidth: 1, borderColor: colors.border, backgroundColor: colors.panel, borderRadius: 16, padding: 14, marginBottom: 8 },
  reviewHeader: { flexDirection: 'row', alignItems: 'center', gap: 9, marginBottom: 6 },
  reviewAvatar: { width: 30, height: 30, borderRadius: 15, backgroundColor: colors.panel2, alignItems: 'center', justifyContent: 'center' },
  reviewAvatarText: { fontFamily: fonts.bodyExtraBold, fontSize: 13, color: colors.muted },
  reviewWho: { flex: 1, minWidth: 0 },
  reviewName: { fontFamily: fonts.bodyBold, fontSize: 14, color: colors.ink },
  reviewDate: { fontFamily: fonts.bodyMedium, fontSize: 11.5, color: colors.faint, marginTop: 1 },
  reviewStars: { fontSize: 12, color: colors.goldDot },
  reviewText: { fontFamily: fonts.body, fontSize: 14, color: colors.muted, lineHeight: 20 },
  lessonLink: { alignSelf: 'center', marginTop: 18 },
  reportLink: { alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 22 },
  reportLinkText: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.muted, textDecorationLine: 'underline' },
  lessonLinkText: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.muted, textDecorationLine: 'underline' },
  bar: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingTop: 10, backgroundColor: colors.bg },
  msgBtn: { width: 56, height: 56, borderRadius: 18, backgroundColor: colors.panel2, alignItems: 'center', justifyContent: 'center' },
  cta: { flex: 1, height: 56, borderRadius: 18, backgroundColor: colors.dark, alignItems: 'center', justifyContent: 'center' },
  ctaText: { fontFamily: fonts.bodyExtraBold, fontSize: 15, color: colors.onRed },
  ctaPrice: { color: colors.gold2 },
});
