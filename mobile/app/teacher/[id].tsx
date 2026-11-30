import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LinearGradient } from 'expo-linear-gradient';
import {
  ActivityIndicator,
  LayoutAnimation,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type PressableInstance,
  type ScrollViewInstance,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { TeacherPhoto } from '../../components/TeacherCard';
import { CurtainTitle, PopIn, RiseIn } from '../../components/ProfileMotion';
import { ReviewCard, ReviewsSheet, StarCoin } from '../../components/ReviewCards';
import ReviewsPage from '../../components/ReviewsPage';
import TeacherPhotoZoom, { type ZoomOrigin } from '../../components/TeacherPhotoZoom';
import TeacherReportSheet from '../../components/TeacherReportSheet';
import TrialLengthSheet from '../../components/TrialLengthSheet';
import TeacherVideo from '../../components/TeacherVideo';
import { useAuth } from '../../lib/auth';
import { amIBlockedBy } from '../../lib/blocks';
import { DAY_NAMES, getTeacherBusyTimes, localDateKey, slotsForDate, todayIn, zonedTimeToUtc, type BusyTime } from '../../lib/bookings';
import { teacherCountry } from '../../lib/countries';
import { getTeacherFirstLessonFeedback, type FeedbackSummary } from '../../lib/firstLessonFeedback';
import { hasTakenTrialWith } from '../../lib/credits';
import { notify } from '../../lib/dialogs';
import { shortDisplayName } from '../../lib/displayName';
import { isFavorite as checkIsFavorite, setFavorite } from '../../lib/favorites';
import { getOrCreateConversation } from '../../lib/messages';
import { loadMarketplaceTeacher } from '../../lib/teachers';
import type { Teacher } from '../../lib/teachers-data';
import { colors, fonts } from '../../lib/theme';
import { useLang, useT } from '../../lib/i18n';

export default function TeacherDetail() {
  const t = useT();
  const { lang } = useLang();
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
  // one trial per teacher (migration_110.sql) - after it, regular lessons
  const [trialTaken, setTrialTaken] = useState(false);
  // the reviews opened whole in a sheet: one from its card, or all of them
  const [reviewSheet, setReviewSheet] = useState<Teacher['reviews'] | null>(null);
  // "Yorumlar": every review, opened from "Tüm ... yorumu göster"
  const [reviewsOpen, setReviewsOpen] = useState(false);
  const { width: windowWidth } = useWindowDimensions();
  // what students said after their first lesson (migration_134.sql) - only
  // totals, and only once 3 students have answered; a tag tapped shows its count
  const [feedback, setFeedback] = useState<FeedbackSummary | null>(null);
  const [countShown, setCountShown] = useState<Set<string>>(new Set());
  // "Hakkımda" folded to a few lines until "Devamını oku"; how many lines
  // the whole text takes (measured once, out of sight)
  const [bioOpen, setBioOpen] = useState(false);
  const [bioLines, setBioLines] = useState<number | null>(null);
  // the sections that have scrolled into view - each heading's red
  // curtain plays the first time (components/ProfileMotion.tsx)
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const revealedRef = useRef(new Set<string>());
  const sectionY = useRef<Record<string, number>>({});
  const scrollY = useRef(0);
  const viewHeight = useRef(0);
  const scrollRef = useRef<ScrollViewInstance>(null);
  // the photo opened large: where the small one is on the screen (it grows out of it)
  const [zoomFrom, setZoomFrom] = useState<ZoomOrigin | null>(null);
  const avatarRef = useRef<PressableInstance>(null);
  const [reportOpen, setReportOpen] = useState(false);
  // the intro video wouldn't play (a deleted file, a format the phone can't
  // play): the big photo again
  const [videoFailed, setVideoFailed] = useState(false);
  const [busyTimes, setBusyTimes] = useState<BusyTime[]>([]);

  useEffect(() => {
    checkIsFavorite(id).then(setIsFav);
  }, [id]);

  useEffect(() => {
    let active = true;
    setFeedback(null);
    setCountShown(new Set());
    getTeacherFirstLessonFeedback(id)
      .then((summary) => {
        if (active) setFeedback(summary);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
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

  // a trial asks its length first: 25 minutes (half the price) or 50
  // (TrialLengthSheet, migration_137.sql)
  const [trialSheet, setTrialSheet] = useState<{ date?: string } | null>(null);

  function book(type: 'trial' | 'lesson', date?: string, minutes?: 25 | 50) {
    if (!teacher) return;
    if (type === 'trial' && !minutes) {
      setTrialSheet({ date });
      return;
    }
    if (!profile) {
      // back to this teacher once signed in
      router.push({ pathname: '/(auth)/login', params: { next: `/teacher/${id}` } });
      return;
    }
    const params: Record<string, string> = { id: teacher.id, type };
    if (date) params.date = date;
    if (type === 'trial' && minutes === 25) params.duration = '25';
    router.push({ pathname: '/booking/[id]', params });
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

  // "Müsait saatler": open times for each of the next 7 days, read the
  // same way the booking screen reads them (taken and past times excluded)
  useEffect(() => {
    if (!teacher) return;
    let active = true;
    getTeacherBusyTimes(teacher.id).then((busy) => {
      if (active) setBusyTimes(busy);
    });
    return () => {
      active = false;
    };
  }, [teacher, focusCount]);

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

  function checkReveal() {
    const bottom = scrollY.current + (viewHeight.current || 700) * 0.85;
    const next = Object.entries(sectionY.current).filter(([key, y]) => y < bottom && !revealedRef.current.has(key));
    if (!next.length) return;
    next.forEach(([key]) => revealedRef.current.add(key));
    setRevealed(new Set(revealedRef.current));
  }

  function sectionLayout(key: string) {
    return (e: LayoutChangeEvent) => {
      sectionY.current[key] = e.nativeEvent.layout.y;
      checkReveal();
    };
  }

  function toggleBio() {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    setBioOpen((open) => !open);
  }

  // "Programımı gör": down to the open times
  function scrollToTimes() {
    const y = sectionY.current.times;
    if (y != null) scrollRef.current?.scrollTo({ y: Math.max(0, y - 8), animated: true });
  }

  function openPhoto() {
    const node = avatarRef.current;
    if (!node) return;
    node.measureInWindow((x, y, width, height) => setZoomFrom({ x, y, width, height }));
  }

  // the phone's own share sheet with the teacher's page on the website
  // (teacher.html reads ?teacher=), the demo teachers included
  function handleShare() {
    if (!teacher) return;
    const url = `https://armus.com.tr/teacher?teacher=${encodeURIComponent(teacher.id)}`;
    const title = t("{0} · ARMUS'ta İngilizce öğretmeni", shortDisplayName(teacher.name));
    Share.share(Platform.OS === 'ios' ? { message: title, url } : { message: `${title}\n${url}`, title }).catch(() => {});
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
        <View style={styles.topBar}>
          <Pressable onPress={goBack} style={styles.iconBtn} hitSlop={4} accessibilityRole="button" accessibilityLabel={t("Geri")}>
            <Ionicons name="arrow-back" size={24} color={INK} />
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

  const reviewCount = teacher.reviewCount > 0 ? teacher.reviewCount : teacher.reviews.length;
  const lessonCount = Number(String(teacher.completedLessons).replace(/[^\d]/g, '')) || 0;
  type Stat = { key: string; value: string; label: string; star?: boolean };
  // the row under the name (design B): the same four figures a student
  // compares teachers by - a new teacher has no rating yet, not a 0
  const stats: Stat[] = [
    teacher.rating
      ? { key: 'rating', value: teacher.rating.toFixed(1), label: t("puan"), star: true }
      : { key: 'rating', value: t("Yeni"), label: t("öğretmen") },
    { key: 'price', value: `₺${teacher.price}`, label: t("ders başına") },
    { key: 'reviews', value: String(reviewCount), label: t("yorum", reviewCount) },
    { key: 'lessons', value: teacher.completedLessons || '0', label: t("ders", lessonCount) },
  ];
  const country = teacherCountry(teacher.country, lang);
  const langs = parseLanguages(teacher.languages);
  const tags = feedbackTags(feedback);
  const bioText = teacher.about.join('\n\n');
  // on the web there's no line count: a long text folds
  const bioFolds = bioLines != null ? bioLines > BIO_LINES : bioText.length > 280;
  const hasVideo = !!teacher.video && /^https:\/\//i.test(teacher.video) && !videoFailed;
  // a review card leaves the next one peeking in at the edge
  const reviewCardWidth = Math.min(windowWidth - 32 - 36, 420);
  // teacher.html: messaging and the complaint button are for students (a
  // guest is sent to sign in first), never on a demo teacher
  const showMessage = !!teacher.isRegistered && (!profile || profile.role === 'student');
  const showReport = !!teacher.isRegistered && profile?.role === 'student';

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.topBar}>
        <Pressable onPress={goBack} style={styles.iconBtn} hitSlop={4} accessibilityRole="button" accessibilityLabel={t("Geri")}>
          <Ionicons name="arrow-back" size={24} color={INK} />
        </Pressable>
        <View style={styles.topRight}>
          <Pressable onPress={handleShare} style={styles.iconBtn} accessibilityRole="button" accessibilityLabel={t("Paylaş")}>
            <Ionicons name="share-outline" size={23} color={INK} />
          </Pressable>
          <Pressable
            onPress={handleToggleFavorite}
            style={styles.iconBtn}
            accessibilityRole="button"
            accessibilityState={{ selected: isFav }}
            accessibilityLabel={isFav ? t("Favorilerden çıkar") : t("Favorilere ekle")}
          >
            <Ionicons name={isFav ? 'heart' : 'heart-outline'} size={24} color={isFav ? colors.red : INK} />
          </Pressable>
        </View>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.list}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        scrollEventThrottle={32}
        onScroll={(e) => {
          scrollY.current = e.nativeEvent.contentOffset.y;
          checkReveal();
        }}
        onLayout={(e) => {
          viewHeight.current = e.nativeEvent.layout.height;
          checkReveal();
        }}
      >
        {/* the intro video when the teacher has one (like the website), else the big photo */}
        {hasVideo ? (
          <TeacherVideo uri={teacher.video!} style={styles.media} onError={() => setVideoFailed(true)} />
        ) : (
          <View style={styles.media}>
            <TeacherPhoto teacher={teacher} style={styles.mediaPhoto} initialsSize={48} />
          </View>
        )}

        {/* the photo sits over the video's bottom edge, the country's flag
            on its corner; a tap opens it large */}
        <View style={styles.head}>
          <Pressable
            ref={avatarRef}
            onPress={openPhoto}
            disabled={!teacher.photo}
            style={styles.avatarFrame}
            accessibilityRole="imagebutton"
            accessibilityLabel={t("Fotoğrafı büyüt")}
          >
            <TeacherPhoto teacher={teacher} style={styles.avatar} initialsSize={28} />
            {!!country?.flag && (
              <View style={styles.flagBadge}>
                <Text style={styles.flagText}>{country.flag}</Text>
              </View>
            )}
          </Pressable>
          <View style={styles.headText}>
            <Text style={styles.name} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
              {shortDisplayName(teacher.name)}
            </Text>
            {!!country && (
              <View style={styles.countryRow}>
                <Ionicons name="location-outline" size={15} color="#3a3a40" />
                <Text style={styles.countryText} numberOfLines={1}>
                  {country.name}
                </Text>
              </View>
            )}
            <Text style={styles.role} numberOfLines={2}>
              {t(teacher.role)}
            </Text>
          </View>
        </View>

        <View style={styles.stats}>
          {stats.map((s, i) => (
            <View key={s.key} style={[styles.stat, i > 0 && styles.statDivided]}>
              <View style={styles.statValueRow}>
                {s.star && <Ionicons name="star" size={15} color={colors.red} />}
                <Text style={styles.statValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
                  {s.value}
                </Text>
              </View>
              <Text style={styles.statLabel} numberOfLines={1}>
                {s.label}
              </Text>
            </View>
          ))}
        </View>

        {teacher.specialties.length > 0 && (
          <View style={styles.spec}>
            <Text style={styles.specTitle}>{t("Uzmanlık alanları")}</Text>
            <View style={[styles.chipRow, styles.specChips]}>
              {teacher.specialties.map((sp) => (
                <View key={sp} style={styles.specChip}>
                  <Text style={styles.specChipText}>{t(sp)}</Text>
                </View>
              ))}
            </View>
            {/* only the hand-written demo profiles say which levels they
                take - a real teacher's application doesn't ask */}
            {!teacher.isRegistered && !!teacher.levelRange && (
              <Text style={styles.specNote}>{t("{0} seviyelere ders veriyor", teacher.levelRange)}</Text>
            )}
          </View>
        )}

        {/* a real teacher was approved by the admins (admin.html); the demo profiles weren't */}
        {teacher.isRegistered && (
          <View style={styles.badge}>
            <Ionicons name="shield-checkmark-outline" size={26} color={PETROL} />
            <View style={styles.badgeText}>
              <Text style={styles.badgeTitle}>{t("ARMUS onaylı öğretmen")}</Text>
              <Text style={styles.badgeNote}>{t("Başvurusu ARMUS ekibi tarafından incelenip onaylandı.")}</Text>
            </View>
          </View>
        )}

        <View style={styles.section} onLayout={sectionLayout('about')}>
          <CurtainTitle text={t("Hakkımda")} style={styles.bigTitle} containerStyle={styles.titleGap} shown={revealed.has('about')} />
          <RiseIn shown={revealed.has('about')} delay={400}>
            <View>
              <Text style={styles.bio} numberOfLines={bioOpen || !bioFolds ? undefined : BIO_LINES}>
                {bioText}
              </Text>
              {bioLines == null && (
                <Text style={[styles.bio, styles.measure]} onTextLayout={(e) => setBioLines(e.nativeEvent.lines.length)} aria-hidden>
                  {bioText}
                </Text>
              )}
              {bioFolds && !bioOpen && (
                <LinearGradient colors={['rgba(255,255,255,0)', '#ffffff']} style={styles.bioFade} pointerEvents="none" />
              )}
            </View>
            {bioFolds && (
              <Pressable onPress={toggleBio} style={styles.readMore} accessibilityRole="button" accessibilityState={{ expanded: bioOpen }}>
                <Text style={styles.readMoreText}>{bioOpen ? t("Daha az göster") : t("Devamını oku")}</Text>
                <Ionicons name={bioOpen ? 'chevron-up' : 'chevron-down'} size={18} color={INK} />
              </Pressable>
            )}
          </RiseIn>
        </View>

        {langs.length > 0 && (
          <View style={styles.section} onLayout={sectionLayout('lang')}>
            <CurtainTitle text={t("Konuştuğu diller")} style={styles.midTitle} containerStyle={styles.titleGap} shown={revealed.has('lang')} />
            <View style={styles.langList}>
              {langs.map((l, i) => (
                <RiseIn key={`${l.name}-${i}`} shown={revealed.has('lang')} delay={450 + i * 90} from="left" style={styles.langRow}>
                  <Text style={styles.langName}>{l.name}</Text>
                  {!!l.level && (
                    <View style={[styles.levelPill, l.native ? styles.levelNative : styles.levelOther]}>
                      <Text style={[styles.levelText, l.native ? styles.levelTextNative : styles.levelTextOther]}>
                        {l.native ? t("Ana dil") : LEVEL_LABELS[l.level.toUpperCase()] ? t(LEVEL_LABELS[l.level.toUpperCase()]) : l.level}
                      </Text>
                    </View>
                  )}
                </RiseIn>
              ))}
            </View>
          </View>
        )}

        {/* design 2: what students said after their first lesson, as tags -
            the bigger, the more of them said it; all of them: filled red */}
        {!!feedback && tags.length > 0 && (
          <View style={styles.section} onLayout={sectionLayout('feedback')}>
            <CurtainTitle
              text={t("Öğrenciler en çok ne diyor?")}
              style={styles.midTitle}
              containerStyle={styles.titleGapSmall}
              shown={revealed.has('feedback')}
            />
            <Text style={styles.feedbackSub}>{t("Ne kadar büyükse, o kadar çok öğrenci söyledi")}</Text>
            <View style={styles.tagCloud}>
              {tags.map((tag, i) => {
                const shownCount = countShown.has(tag.key);
                return (
                  <PopIn key={tag.key} shown={revealed.has('feedback')} delay={350 + i * 110} tilt={TAG_TILTS[i % TAG_TILTS.length]}>
                    <Pressable
                      onPress={() =>
                        setCountShown((prev) => {
                          const next = new Set(prev);
                          if (next.has(tag.key)) next.delete(tag.key);
                          else next.add(tag.key);
                          return next;
                        })
                      }
                      style={[styles.fbTag, tag.all && styles.fbTagAll]}
                      accessibilityRole="button"
                      accessibilityLabel={`${t(tag.statement)}, ${tag.yes}/${tag.answered}`}
                    >
                      <Text style={[styles.fbTagText, { fontSize: tag.size }, tag.all && styles.fbTagTextAll]}>{t(tag.statement)}</Text>
                      {shownCount && (
                        <Text style={[styles.fbTagCount, tag.all && styles.fbTagTextAll]}>
                          {tag.yes}/{tag.answered}
                        </Text>
                      )}
                    </Pressable>
                  </PopIn>
                );
              })}
            </View>
            <Text style={styles.feedbackHint}>{t("Bir etikete dokun, kaç öğrencinin söylediğini gör")}</Text>
            <View style={styles.feedbackNote}>
              <Ionicons name="document-text-outline" size={17} color={colors.muted} />
              <Text style={styles.feedbackNoteText}>{t("{0} öğrencinin ilk ders sonrası cevaplarına göre", feedback.responses)}</Text>
            </View>
          </View>
        )}

        <View style={styles.section} onLayout={sectionLayout('schedule')}>
          <RiseIn shown={revealed.has('schedule')} delay={200}>
            <Pressable onPress={scrollToTimes} style={styles.scheduleBtn} accessibilityRole="button">
              <Ionicons name="calendar-outline" size={19} color={INK} />
              <Text style={styles.scheduleText}>{t("Programımı gör")}</Text>
            </Pressable>
          </RiseIn>
        </View>

        <View style={styles.section} onLayout={sectionLayout('times')}>
          <CurtainTitle text={t("Müsait saatler")} style={styles.midTitle} containerStyle={styles.titleGap} shown={revealed.has('times')} />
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
        </View>

        {/* like the big marketplaces: the overall rating, then the reviews
            as cards to swipe through (components/ReviewCards.tsx) */}
        <View style={styles.section} onLayout={sectionLayout('reviews')}>
          <CurtainTitle text={t("Öğrencilerim ne diyor")} style={styles.bigTitle} containerStyle={styles.titleGap} shown={revealed.has('reviews')} />
          {teacher.reviews.length === 0 ? (
            <Text style={styles.hint}>{t("Henüz yorum yok. İlk dersten sonra öğrencilerin yorumları burada görünür.")}</Text>
          ) : (
            <>
              {!!teacher.rating && (
                <RiseIn shown={revealed.has('reviews')} delay={350}>
                  <View style={styles.scoreRow}>
                    <Text style={styles.score}>{Number.isInteger(teacher.rating) ? String(teacher.rating) : teacher.rating.toFixed(1)}</Text>
                    <StarCoin />
                  </View>
                  <Text style={styles.scoreNote}>{t("{0} öğrenci yorumuna göre", reviewCount)}</Text>
                </RiseIn>
              )}
              <RiseIn shown={revealed.has('reviews')} delay={500} from="left">
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  snapToInterval={reviewCardWidth + 12}
                  decelerationRate="fast"
                  style={styles.reviewRail}
                  contentContainerStyle={styles.reviewRailContent}
                >
                  {teacher.reviews.slice(0, 10).map((r, i) => (
                    <ReviewCard key={i} review={r} width={reviewCardWidth} onMore={() => setReviewSheet([r])} />
                  ))}
                </ScrollView>
              </RiseIn>
              {teacher.reviews.length > 1 && (
                <Pressable onPress={() => setReviewsOpen(true)} style={styles.allReviewsBtn} accessibilityRole="button">
                  <Text style={styles.readMoreText}>{t("Tüm {0} yorumu göster", teacher.reviews.length)}</Text>
                </Pressable>
              )}
            </>
          )}
        </View>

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

      <ReviewsSheet reviews={reviewSheet} title={t("Öğrencilerim ne diyor")} onClose={() => setReviewSheet(null)} />

      <TrialLengthSheet
        visible={!!trialSheet}
        lessonPrice={Number(teacher.price)}
        onClose={() => setTrialSheet(null)}
        onPick={(minutes) => {
          const date = trialSheet?.date;
          setTrialSheet(null);
          book('trial', date, minutes);
        }}
      />

      <ReviewsPage
        visible={reviewsOpen}
        teacher={teacher}
        reviewCount={reviewCount}
        feedback={feedback}
        onClose={() => setReviewsOpen(false)}
        bookLabel={trialTaken ? t("Ders rezerve et") : t("Deneme dersi rezerve et")}
        // the page closes first, then the next screen opens
        onBook={() => {
          setReviewsOpen(false);
          setTimeout(() => book(trialTaken ? 'lesson' : 'trial'), 260);
        }}
        onMessage={
          showMessage
            ? () => {
                setReviewsOpen(false);
                setTimeout(handleMessage, 260);
              }
            : undefined
        }
        messaging={messaging}
      />

      <TeacherPhotoZoom
        teacher={teacher}
        name={shortDisplayName(teacher.name)}
        country={country}
        origin={zoomFrom}
        onClose={() => setZoomFrom(null)}
      />

      {showReport && profile && (
        <TeacherReportSheet
          visible={reportOpen}
          teacherId={teacher.id}
          teacherName={shortDisplayName(teacher.name)}
          reporterId={profile.id}
          onClose={() => setReportOpen(false)}
        />
      )}

      <View style={[styles.bar, { paddingBottom: Math.max(insets.bottom, 14) }]}>
        {/* the page fades out under the bar */}
        <LinearGradient colors={['rgba(255,255,255,0)', '#ffffff']} style={styles.barFade} pointerEvents="none" />
        {showMessage && (
          <Pressable onPress={handleMessage} disabled={messaging} style={styles.msgBtn} accessibilityRole="button" accessibilityLabel={t("Mesaj gönder")}>
            {messaging ? <ActivityIndicator color={INK} /> : <Ionicons name="chatbox-ellipses-outline" size={23} color={INK} />}
          </Pressable>
        )}
        <Pressable
          onPress={() => book(trialTaken ? 'lesson' : 'trial')}
          style={({ pressed }) => [styles.cta, { opacity: pressed ? 0.88 : 1 }]}
          accessibilityRole="button"
        >
          <Text style={styles.ctaText}>{trialTaken ? t("Ders rezerve et") : t("Deneme dersi rezerve et")}</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

// "Hakkımda" shows this many lines until "Devamını oku"
const BIO_LINES = 5;

// a language's level on the application form (apply-teacher.html: "Ana
// dil", C2 ... A1), written out
const LEVEL_LABELS: Record<string, string> = {
  A1: 'Başlangıç A1',
  A2: 'Temel A2',
  B1: 'Orta B1',
  B2: 'Orta üstü B2',
  C1: 'İleri C1',
  C2: 'Ustalık C2',
};

// "Türkçe (Ana dil), İngilizce (C1)" → [{ Türkçe, Ana dil, native }, { İngilizce, C1 }];
// the demo teachers' "English / Türkçe" has no levels
function parseLanguages(raw: string) {
  return raw
    .split(/\s*[\/,]\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^(.*?)\s*\((.*)\)\s*$/);
      const level = m ? m[2].trim() : null;
      return { name: (m ? m[1] : part).trim(), level, native: !!level && /^(ana dil|native)$/i.test(level) };
    });
}

// the first-lesson tags lean a little, each its own way
const TAG_TILTS = [-2, 1.5, -1, 2, -1.5, 1];

// The first-lesson answers as tags (design 2): only what most of those who
// answered said yes to (a statement on the profile reads as something
// students say), most said first, sized from 14 to 22 by how many said it,
// and filled red when every one of them did.
function feedbackTags(summary: FeedbackSummary | null) {
  if (!summary) return [];
  const rows = summary.stats
    .filter((s) => s.answered > 0 && s.yes / s.answered >= 0.5)
    .map((s) => ({ ...s, share: s.yes / s.answered }))
    .sort((a, b) => b.share - a.share || b.yes - a.yes);
  if (!rows.length) return [];
  const top = rows[0].share;
  const low = rows[rows.length - 1].share;
  return rows.map((r) => ({
    ...r,
    all: r.yes === r.answered,
    size: top === low ? 18 : Math.round(14 + ((r.share - low) / (top - low)) * 8),
  }));
}

// teacher profile design B: white, the photo over the video's edge, the
// name and figures in Inter Tight, the booking button in ARMUS red
const MEDIA_HEIGHT = 222;
const INK = '#141416';
const PETROL = '#1f5f5b';
const HAIRLINE = '#e8e8ea';

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#ffffff' },
  list: { flex: 1, backgroundColor: '#ffffff' },
  centered: { alignItems: 'center', justifyContent: 'center' },
  content: { paddingBottom: 40 },
  notFound: { fontFamily: fonts.body, color: colors.muted, textAlign: 'center', marginTop: 40, paddingHorizontal: 28, lineHeight: 21 },
  retryBtn: { alignSelf: 'center', marginTop: 14 },
  retryText: { fontFamily: fonts.bodyBold, fontSize: 14, color: colors.red, textDecorationLine: 'underline' },
  topBar: { height: 52, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 8, backgroundColor: '#ffffff' },
  topRight: { flexDirection: 'row', gap: 2 },
  iconBtn: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  media: { width: '100%', height: MEDIA_HEIGHT, overflow: 'hidden', backgroundColor: colors.panel2 },
  // taller than the box and hanging below it: a portrait photo shows the
  // face, not the middle of the photo
  mediaPhoto: { position: 'absolute', left: 0, right: 0, top: 0, height: MEDIA_HEIGHT + 70 },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 14, paddingHorizontal: 16 },
  avatarFrame: {
    marginTop: -42,
    padding: 4,
    borderRadius: 16,
    backgroundColor: '#ffffff',
    shadowColor: '#000000',
    shadowOpacity: 0.14,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 5 },
    elevation: 5,
    zIndex: 2,
  },
  avatar: { width: 92, height: 92, borderRadius: 12 },
  flagBadge: {
    position: 'absolute',
    right: -8,
    bottom: -8,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  flagText: { fontSize: 19, lineHeight: 24 },
  countryRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 6 },
  countryText: { flexShrink: 1, fontFamily: fonts.bodySemibold, fontSize: 14.5, color: '#3a3a40' },
  headText: { flex: 1, minWidth: 0, paddingTop: 12 },
  name: { fontFamily: fonts.tight, fontSize: 34, lineHeight: 38, letterSpacing: -1.1, color: INK, includeFontPadding: false },
  role: { fontFamily: fonts.body, fontSize: 14.5, lineHeight: 20, color: colors.muted, marginTop: 5 },
  stats: {
    flexDirection: 'row',
    marginHorizontal: 16,
    marginTop: 20,
    paddingVertical: 14,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: HAIRLINE,
  },
  stat: { flex: 1, minWidth: 0, alignItems: 'center', paddingHorizontal: 4 },
  statDivided: { borderLeftWidth: 1, borderLeftColor: HAIRLINE },
  statValueRow: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%' },
  statValue: { fontFamily: fonts.tightBold, fontSize: 21, letterSpacing: -0.4, color: INK, flexShrink: 1 },
  statLabel: { fontFamily: fonts.body, fontSize: 13, color: colors.muted, marginTop: 3 },
  spec: { marginHorizontal: 16, marginTop: 22, padding: 16, borderRadius: 14, backgroundColor: colors.champagne },
  specTitle: { fontFamily: fonts.bodyBold, fontSize: 15.5, color: '#3d3833' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  specChips: { marginTop: 10 },
  specChip: { backgroundColor: '#ffffff', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6 },
  specChipText: { fontFamily: fonts.bodySemibold, fontSize: 13.5, color: colors.champagneText },
  specNote: { fontFamily: fonts.body, fontSize: 14, color: colors.champagneText, marginTop: 10 },
  badge: { flexDirection: 'row', alignItems: 'flex-start', gap: 14, marginHorizontal: 16, marginTop: 24 },
  badgeText: { flex: 1, minWidth: 0 },
  badgeTitle: { fontFamily: fonts.bodySemibold, fontSize: 16.5, color: PETROL, marginTop: 2 },
  badgeNote: { fontFamily: fonts.body, fontSize: 14.5, lineHeight: 20, color: '#55555b', marginTop: 3 },
  section: { paddingHorizontal: 16, marginTop: 30 },
  bigTitle: { fontFamily: fonts.tight, fontSize: 34, lineHeight: 39, letterSpacing: -1.3, color: INK },
  midTitle: { fontFamily: fonts.tight, fontSize: 22, lineHeight: 27, letterSpacing: -0.6, color: INK },
  titleGap: { marginBottom: 14 },
  titleGapSmall: { marginBottom: 6 },
  scoreRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  score: { fontFamily: fonts.tight, fontSize: 58, lineHeight: 64, letterSpacing: -2, color: INK },
  scoreNote: { fontFamily: fonts.body, fontSize: 15, color: colors.muted, marginTop: 2 },
  reviewRail: { marginTop: 20, marginRight: -16 },
  reviewRailContent: { gap: 12, paddingRight: 16 },
  allReviewsBtn: {
    marginTop: 18,
    height: 52,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#dcdce0',
    alignItems: 'center',
    justifyContent: 'center',
  },
  feedbackSub: { fontFamily: fonts.body, fontSize: 14.5, color: colors.muted, marginBottom: 16 },
  tagCloud: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  fbTag: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
    borderRadius: 999,
    borderWidth: 1.5,
    borderColor: '#e4e4e7',
    backgroundColor: '#ffffff',
    paddingHorizontal: 15,
    paddingVertical: 9,
  },
  fbTagAll: { backgroundColor: colors.red, borderColor: colors.red },
  fbTagText: { fontFamily: fonts.tightBold, letterSpacing: -0.2, color: INK },
  fbTagTextAll: { color: '#ffffff' },
  fbTagCount: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.muted },
  feedbackHint: { fontFamily: fonts.body, fontSize: 13, color: colors.faint, marginTop: 14 },
  feedbackNote: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 14 },
  feedbackNoteText: { flex: 1, fontFamily: fonts.body, fontSize: 14, lineHeight: 20, color: colors.muted },
  bio: { fontFamily: fonts.bodyMedium, fontSize: 16, lineHeight: 25, color: INK },
  measure: { position: 'absolute', left: 0, right: 0, top: 0, opacity: 0 },
  bioFade: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 40 },
  readMore: {
    marginTop: 14,
    height: 50,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#dcdce0',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  readMoreText: { fontFamily: fonts.tightSemibold, fontSize: 17, color: INK },
  langList: { gap: 12 },
  langRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  langName: { fontFamily: fonts.body, fontSize: 17, color: INK },
  levelPill: { borderRadius: 6, paddingHorizontal: 10, paddingVertical: 5 },
  levelNative: { backgroundColor: '#dff0ec' },
  levelOther: { backgroundColor: '#e3e8f7' },
  levelText: { fontFamily: fonts.bodySemibold, fontSize: 15 },
  levelTextNative: { color: '#174d49' },
  levelTextOther: { color: '#243270' },
  scheduleBtn: {
    height: 52,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: INK,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  scheduleText: { fontFamily: fonts.tightSemibold, fontSize: 17, color: INK },
  hint: { fontFamily: fonts.bodyMedium, fontSize: 13, color: colors.faint, lineHeight: 19, marginBottom: 12 },
  dayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderColor: HAIRLINE,
    backgroundColor: '#ffffff',
    borderRadius: 12,
    padding: 10,
    marginBottom: 8,
  },
  dayRowOff: { borderStyle: 'dashed', borderColor: colors.champagneDeep, backgroundColor: 'transparent' },
  dayBadge: { width: 44, alignItems: 'center', backgroundColor: colors.champagne, borderRadius: 8, paddingVertical: 5 },
  dayBadgeName: { fontFamily: fonts.bodySemibold, fontSize: 11, color: colors.champagneText },
  dayBadgeNum: { fontFamily: fonts.tightBold, fontSize: 17, color: INK },
  dayText: { flex: 1, fontFamily: fonts.bodySemibold, fontSize: 14.5, color: INK },
  dayTextOff: { color: '#b5b5b5' },
  lessonLink: { alignSelf: 'center', marginTop: 26 },
  lessonLinkText: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.muted, textDecorationLine: 'underline' },
  reportLink: { alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 22 },
  reportLinkText: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.muted, textDecorationLine: 'underline' },
  bar: { flexDirection: 'row', gap: 12, paddingHorizontal: 16, paddingTop: 12, backgroundColor: '#ffffff' },
  barFade: { position: 'absolute', left: 0, right: 0, top: -28, height: 28 },
  msgBtn: {
    width: 50,
    height: 50,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: '#dcdce0',
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cta: { flex: 1, height: 50, borderRadius: 12, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'center' },
  ctaText: { fontFamily: fonts.tightSemibold, fontSize: 17, letterSpacing: -0.2, color: '#ffffff' },
});
