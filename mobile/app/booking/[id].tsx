import Ionicons from '@expo/vector-icons/Ionicons';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import WebView from 'react-native-webview';

import { failure, select, success } from '../../lib/haptics';
import Button from '../../components/Button';
import PayerConsent from '../../components/PayerConsent';
import {
  CalendarCard,
  DurationTiles,
  EASE_OUT,
  HAIR,
  INK,
  NATIVE_DRIVER,
  PartTabs,
  TimeChips,
  motionReduced,
  viewerZoneLabel,
} from '../../components/SlotPicker';
import WithdrawalConsent from '../../components/WithdrawalConsent';
import { isValidTurkishIdentityNumber, normalizeTurkishPhone } from '../../lib/payer';
import { useAuth } from '../../lib/auth';
import {
  formatLessonWhenForViewer,
  getTeacherBusyTimes,
  lessonTypeLabel,
  localDateKey,
  slotsForDate,
  earliestBookable,
  todayIn,
  trialPrice,
  zonedTimeToUtc,
  type BusyTime,
  type Slot,
} from '../../lib/bookings';
import {
  formatMoney,
  getAvailableCredits,
  hasTakenTrialWith,
  pickCreditForBooking,
  type CreditCoverage,
  type LessonCredit,
} from '../../lib/credits';
import { amIBlockedBy } from '../../lib/blocks';
import { shortDisplayName } from '../../lib/displayName';
import {
  createPayment,
  forgetCheckout,
  openCheckoutFor,
  parsePaymentRedirect,
  paymentRedirectType,
  rememberCheckout,
  type CreatePaymentParams,
} from '../../lib/payments';
import { loadMarketplaceTeacher } from '../../lib/teachers';
import type { Teacher } from '../../lib/teachers-data';
import { colors, fonts, radius } from '../../lib/theme';
import { useT } from '../../lib/i18n';

// The next 10 days, starting on the TEACHER's own today - lesson dates are
// wall-clock dates in the teacher's timezone (booking.html's
// teacherTodayAnchor does the same). Built when the screen opens, not when
// the app starts: a phone keeps the app in memory for days, and a list
// made once at startup began on a day already gone after the first
// midnight (no times on it, the last bookable day missing). localDateKey
// reads the calendar day of the plain local Date todayIn() returns, never
// toISOString()'s UTC day.
function buildDateOptions(timeZone: string) {
  const today = todayIn(timeZone);
  return Array.from({ length: 10 }, (_, i) => {
    const date = new Date(today);
    date.setDate(today.getDate() + i);
    return { date, key: localDateKey(date) };
  });
}

type Phase = 'picking' | 'checkout' | 'success' | 'error';

export default function Booking() {
  const t = useT();
  const { id, type: typeParam, date: dateParam, duration: durationParam } = useLocalSearchParams<{
    id: string;
    type?: string;
    date?: string;
    duration?: string;
  }>();
  const { profile } = useAuth();
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  // one trial per teacher (migration_110.sql): a student who's had theirs
  // with this teacher is switched to a regular lesson, with a notice
  const [type, setType] = useState<'trial' | 'lesson'>(typeParam === 'lesson' ? 'lesson' : 'trial');
  // migration_137.sql: a trial is 25 minutes (half the price) or 50 -
  // picked on the teacher's profile, changeable on the tiles here; a
  // regular lesson is always 50
  const [trialMinutes, setTrialMinutes] = useState<25 | 50>(durationParam === '25' ? 25 : 50);
  const minutes = type === 'trial' ? trialMinutes : 50;
  const [trialTakenNotice, setTrialTakenNotice] = useState(false);
  // a teacher who blocked this student (migration_101.sql): the booking
  // insert is refused, but only after a card has been charged - so the
  // screen says so and offers no checkout (the chat screen does the same)
  const [blockedByTeacher, setBlockedByTeacher] = useState(false);
  // lessons are booked from a student account - a teacher could open this
  // screen from another teacher's profile (or their own) and pay
  const teacherAccount = profile?.role === 'teacher';
  const cannotBook = blockedByTeacher || teacherAccount;

  const [teacher, setTeacher] = useState<Teacher | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const dateOptions = useMemo(() => buildDateOptions(teacher?.timezone || 'Europe/Istanbul'), [teacher]);
  const [credits, setCredits] = useState<LessonCredit[]>([]);
  const [busyTimes, setBusyTimes] = useState<BusyTime[]>([]);
  const [redrawn, setRedrawn] = useState(0);

  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [selectedTime, setSelectedTime] = useState<string | null>(null);
  const [phone, setPhone] = useState('');
  const [identityNumber, setIdentityNumber] = useState('');
  const [payerConsent, setPayerConsent] = useState(false);
  const [withdrawalConsent, setWithdrawalConsent] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [phase, setPhase] = useState<Phase>('picking');
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const [creditApplied, setCreditApplied] = useState(false);
  // the part-of-day tab picked by hand (null: the one with the picked time, or the first)
  const [partKey, setPartKey] = useState<string | null>(null);
  // the bottom bar rises once a time is picked; the list scrolls clear of it
  const [barHeight, setBarHeight] = useState(130);
  const barIn = useRef(new Animated.Value(0)).current;
  const pillPop = useRef(new Animated.Value(1)).current;
  const scrollRef = useRef<ScrollViewInstance>(null);

  useEffect(() => {
    let active = true;
    loadMarketplaceTeacher(id).then((t) => {
      if (!active) return;
      setLoadFailed(t === 'error');
      setTeacher(t === 'error' ? null : t);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [id, attempt]);

  useEffect(() => {
    if (!profile || !teacher?.isRegistered) return;
    let active = true;
    amIBlockedBy(teacher.id).then((blocked) => {
      if (active) setBlockedByTeacher(blocked);
    });
    return () => {
      active = false;
    };
  }, [profile?.id, teacher]);

  useEffect(() => {
    if (!profile || !teacher) return;
    getAvailableCredits(profile.id).then((list) => setCredits(list || []));
    if (type === 'trial') {
      hasTakenTrialWith(profile.id, teacher.id).then((taken) => {
        if (taken) {
          setType('lesson');
          setTrialTakenNotice(true);
        }
      });
    }
  }, [profile, teacher, type]);

  // what a lesson credit covers here (migration_110.sql): all of it, or
  // part of it with the difference by card - create-payment decides the
  // same way
  // what this lesson costs: a 25-minute trial half the teacher's price
  const price = teacher ? (type === 'trial' ? trialPrice(Number(teacher.price), minutes) : Number(teacher.price)) : 0;
  const coverage: CreditCoverage | null = useMemo(
    () => (teacher ? pickCreditForBooking(credits, teacher.id, type, price, minutes) : null),
    [credits, teacher, type, price, minutes]
  );
  const coversAll = !!coverage && coverage.topUp === 0;
  const needsCard = !coversAll;

  // Without this, the picker can't tell a slot someone else already took
  // apart from a genuinely open one - it would show as pickable right up
  // until the booking itself fails server-side (bookings_teacher_slot_unique).
  useEffect(() => {
    if (!teacher) return;
    let active = true;
    getTeacherBusyTimes(teacher.id).then((busy) => {
      if (active) setBusyTimes(busy);
    });
    return () => {
      active = false;
    };
  }, [teacher]);

  // re-checked after a slot_taken redirect (below) - the slot that was
  // just lost to another student needs to grey out immediately, not only
  // on the next time this screen happens to remount.
  function refreshBusyTimes() {
    if (teacher) getTeacherBusyTimes(teacher.id).then(setBusyTimes);
  }

  // re-read whenever the student comes back from the card page: a lost
  // slot or a passed time turns the payment into a lesson credit, a failed
  // or abandoned payment gives a held credit back. Without this the screen
  // still asked for the card (and the next tap only said "your credit was
  // used in the meantime") although a credit now covered the lesson.
  function refreshCredits() {
    if (profile) getAvailableCredits(profile.id).then((list) => list && setCredits(list));
  }

  // one checkout's outcome is handled once: the WebView reports the same
  // redirect more than once (loading start, loading end)
  const checkoutHandled = useRef(false);
  // a second tap while the first is still checking the credits / starting
  // the payment must not start a second one
  const confirming = useRef(false);
  // what the open checkout page is paying for
  const checkoutParams = useRef<CreatePaymentParams | null>(null);

  const selectedDateInfo = dateOptions.find((d) => d.key === selectedDate) || null;

  const slots: Slot[] = useMemo(() => {
    if (!teacher || !selectedDateInfo) return [];
    // a time that has already started, or is inside the teacher's notice,
    // can't be booked (create-payment refuses it) - grey it out rather than
    // let it fail at "Ödemeye Geç"
    const earliest = earliestBookable(teacher);
    return slotsForDate(teacher, selectedDateInfo.key, selectedDateInfo.date.getDay(), busyTimes, minutes).map((slot) => ({
      ...slot,
      available: slot.available && zonedTimeToUtc(selectedDateInfo.key, slot.time, teacher.timezone).getTime() > earliest,
    }));
    // redrawn: a time slipped inside the notice while the screen was open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teacher, selectedDateInfo, busyTimes, minutes, redrawn]);

  // the picked time is gone (a longer lesson doesn't fit there, someone
  // else took it): not kept behind the button
  useEffect(() => {
    if (selectedTime && slots.length && !slots.some((s) => s.time === selectedTime && s.available)) setSelectedTime(null);
  }, [slots, selectedTime]);

  // which of the bookable days have at least one open time (calendar dots)
  const openDays = useMemo(() => {
    const out: Record<string, boolean> = {};
    if (!teacher) return out;
    const earliest = earliestBookable(teacher);
    for (const d of dateOptions) {
      out[d.key] = slotsForDate(teacher, d.key, d.date.getDay(), busyTimes, minutes).some(
        (slot) => slot.available && zonedTimeToUtc(d.key, slot.time, teacher.timezone).getTime() > earliest
      );
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teacher, busyTimes, minutes, redrawn]);

  // open on the first day that has a free time, so times show right away
  useEffect(() => {
    if (selectedDate || !teacher) return;
    // a day picked on the profile's "Saatler" tab comes along as ?date=
    const first = dateOptions.find((d) => d.key === dateParam && openDays[d.key]) ?? dateOptions.find((d) => openDays[d.key]);
    if (first) setSelectedDate(first.key);
  }, [openDays, teacher, selectedDate]);

  // Every teacher-local time shown to the student (slot grid, summary,
  // success screen) converts through this - a slot picked in the
  // teacher's own calendar grid, not the viewer's. A slot near midnight
  // could otherwise pair a date read straight off the teacher-local
  // dateKey with a time already converted to the viewer's zone, showing
  // a date/time that don't actually belong to the same real moment -
  // mirrors booking.html's identical fix (armusFormatDateLabelForViewer/
  // armusFormatSlotTimeRangeForViewer, bookings.js) for the same reason.
  function whenForViewer(dateKey: string, time: string) {
    return teacher ? formatLessonWhenForViewer({ date: dateKey, time, teacherTimezone: teacher.timezone, durationMinutes: minutes }) : null;
  }

  const selectedWhen = selectedDateInfo && selectedTime ? whenForViewer(selectedDateInfo.key, selectedTime) : null;
  // the bar keeps its last words while it slides away
  const lastWhen = useRef(selectedWhen);
  if (selectedWhen) lastWhen.current = selectedWhen;

  function pickDate(key: string) {
    select();
    setSelectedDate(key);
    setSelectedTime(null);
    setPartKey(null);
    setError('');
  }

  const barShown = !!(selectedDate && selectedTime);
  useEffect(() => {
    if (motionReduced()) {
      barIn.setValue(barShown ? 1 : 0);
      return;
    }
    Animated.timing(barIn, { toValue: barShown ? 1 : 0, duration: 450, easing: EASE_OUT, useNativeDriver: NATIVE_DRIVER }).start();
  }, [barShown, barIn]);

  // the header's "25 dk · ₺400" gives a little bump when the length changes
  const pillReady = useRef(false);
  useEffect(() => {
    if (!pillReady.current || motionReduced()) {
      pillReady.current = true;
      return;
    }
    pillPop.setValue(0.88);
    Animated.spring(pillPop, { toValue: 1, friction: 4, tension: 170, useNativeDriver: NATIVE_DRIVER }).start();
  }, [minutes, pillPop]);

  // a message is shown at the bottom of the list (under the phone / ID
  // fields): bring it into view, the button that caused it is in the bar
  useEffect(() => {
    if (error) scrollRef.current?.scrollToEnd({ animated: true });
  }, [error]);

  // A trial that just completed is the moment to offer a real weekly
  // package with this same teacher instead of the plain success screen -
  // matches booking a regular lesson, which still shows the checkmark.
  // bookedType: what the booking really became (payment-callback books a
  // trial as a regular lesson when the student's trial with this teacher
  // was already taken meanwhile).
  function finishBooking(creditApplied: boolean, bookedType: string = type) {
    success();
    if (bookedType === 'trial' && teacher) {
      // the booked slot comes along, so the package screen confirms the
      // trial first - it used to open with no word that the trial (maybe
      // just paid for by card) was booked at all
      const params: Record<string, string> = { teacherId: teacher.id };
      if (selectedDate && selectedTime) {
        params.bookedDate = selectedDate;
        params.bookedTime = selectedTime;
        if (minutes === 25) params.bookedMinutes = '25';
      }
      router.replace({ pathname: '/package/[teacherId]', params });
      return;
    }
    setCreditApplied(creditApplied);
    setPhase('success');
  }

  async function handleConfirm() {
    if (!teacher || !profile || !selectedDate || !selectedTime || submitting || confirming.current || cannotBook) return;
    confirming.current = true;
    setSubmitting(true);
    try {
      await confirmBooking(teacher, profile.id, selectedDate, selectedTime);
    } finally {
      confirming.current = false;
      setSubmitting(false);
    }
  }

  async function confirmBooking(teacher: Teacher, studentId: string, selectedDate: string, selectedTime: string) {
    if (needsCard) {
      // the website checkout's own checks (lib/payer.ts)
      if (!normalizeTurkishPhone(phone)) {
        setError(t("Lütfen geçerli bir cep telefonu numarası gir."));
        return;
      }
      if (!isValidTurkishIdentityNumber(identityNumber)) {
        setError(t("Lütfen geçerli bir T.C. kimlik numarası gir (11 haneli)."));
        return;
      }
      if (!payerConsent) {
        setError(t("Devam etmek için kimlik ve ödeme bilgilerinin işlenmesini kabul etmelisin."));
        return;
      }
      if (!withdrawalConsent) {
        setError(t("Ödemeye geçmek için cayma hakkıyla ilgili onay kutusunu işaretlemelisin."));
        return;
      }
    }

    setError('');
    const params: CreatePaymentParams = {
      teacherId: teacher.id,
      teacherName: teacher.name,
      type,
      date: selectedDate,
      time: selectedTime,
      price,
      // migration_137.sql: create-payment prices a 25-minute trial itself
      duration: minutes,
      phone: normalizeTurkishPhone(phone) || phone,
      identityNumber: identityNumber.replace(/\D/g, ''),
      withdrawalConsent: needsCard && withdrawalConsent,
      // what the card page charges: a top-up page and a full-price page
      // for the same lesson are different pages
      charge: needsCard ? (coverage ? coverage.topUp : price) : 0,
    };

    // this lesson's checkout the student stepped back out of: opened again
    // (create-payment refuses a second one while it's open). Checked before
    // the credit re-check below: while that page is open its credit is
    // held for it, which read as "your credit was used elsewhere"
    const reopen = needsCard ? openCheckoutFor(studentId, params) : null;
    if (reopen) {
      checkoutParams.current = params;
      checkoutHandled.current = false;
      setCheckoutUrl(reopen);
      setPhase('checkout');
      return;
    }

    // the credit picture was read when the screen opened - if a credit got
    // used somewhere else since (another device), the card fields may be
    // hidden while the card is now needed. Re-check right before paying.
    const fresh = await getAvailableCredits(studentId);
    if (fresh) {
      const freshCoverage = pickCreditForBooking(fresh, teacher.id, type, price, minutes);
      const mode = (c: CreditCoverage | null) => (!c ? 'none' : c.topUp > 0 ? `topup-${c.topUp}` : 'full');
      if (mode(freshCoverage) !== mode(coverage)) {
        setCredits(fresh);
        setError(t("Ders hakkın bu arada kullanıldı. Devam etmek için aşağıdaki bilgileri kontrol et."));
        return;
      }
    }

    const result = await createPayment(params);

    if (!result.ok) {
      if (result.trialAlreadyTaken && type === 'trial') {
        setType('lesson');
        setTrialTakenNotice(true);
        setError('');
        return;
      }
      setError(result.error);
      // this time can't be booked after all: off the list, so the same tap
      // doesn't end the same way
      if (result.code === 'slot_taken' || result.code === 'booking_notice') {
        setSelectedTime(null);
        refreshBusyTimes();
        setRedrawn((n) => n + 1);
      } else if (result.code === 'own_lesson') {
        setSelectedTime(null);
      } else if (result.code === 'credit_held') {
        refreshCredits();
      }
      return;
    }

    if (result.bookedDirectly) {
      finishBooking(result.creditApplied);
      return;
    }

    rememberCheckout(studentId, params, result.paymentPageUrl);
    checkoutParams.current = params;
    checkoutHandled.current = false;
    setCheckoutUrl(result.paymentPageUrl);
    setPhase('checkout');
  }

  if (loading) {
    return (
      <SafeAreaView style={[styles.screen, styles.centered]}>
        <ActivityIndicator color={colors.red} />
      </SafeAreaView>
    );
  }

  if (!teacher) {
    // a way out: this screen can be the first one (a notification, a link)
    return (
      <SafeAreaView style={styles.screen}>
        <Text style={styles.notFound}>
          {loadFailed ? t("Öğretmen yüklenemedi. İnternet bağlantını kontrol edip tekrar dene.") : t("Öğretmen bulunamadı.")}
        </Text>
        <View style={{ paddingHorizontal: 32, marginTop: 24, gap: 12 }}>
          {loadFailed && (
            <Button
              label={t("Tekrar dene")}
              onPress={() => {
                setLoading(true);
                setAttempt((n) => n + 1);
              }}
            />
          )}
          <Button label={t("Geri Dön")} variant="outline" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
        </View>
      </SafeAreaView>
    );
  }

  if (phase === 'checkout' && checkoutUrl) {
    return (
      <SafeAreaView style={styles.screen} edges={['top']}>
        <View style={styles.checkoutHeader}>
          {/* the page stays open on iyzico's side (it's opened again for the
              same time) - and a credit it holds for a top-up only comes back
              once it expires, so the credits aren't re-read here: a re-read
              showed that credit as gone and the full price */}
          <Pressable
            onPress={() => {
              checkoutHandled.current = true;
              setPhase('picking');
            }}
            style={styles.backBtn}
          >
            <Text style={styles.backText}>{t("← Vazgeç")}</Text>
          </Pressable>
          <Text style={styles.checkoutTitle}>{t("Güvenli ödeme")}</Text>
        </View>
        <WebView
          source={{ uri: checkoutUrl }}
          startInLoadingState
          renderLoading={() => <ActivityIndicator color={colors.ink} style={{ marginTop: 40 }} />}
          onNavigationStateChange={(navState) => {
            const status = parsePaymentRedirect(navState.url);
            if (!status || checkoutHandled.current) return;
            checkoutHandled.current = true;
            if (checkoutParams.current) forgetCheckout(profile?.id || '', checkoutParams.current);
            if (status === 'success') {
              finishBooking(false, paymentRedirectType(navState.url) ?? type);
              return;
            }
            refreshCredits();
            if (status === 'failed') {
              setPhase('picking');
              failure();
              setError(t("Ödeme tamamlanmadı ya da iptal edildi. Rezervasyon oluşturulmadı — istersen tekrar deneyebilirsin."));
            } else if (status === 'slot_taken') {
              setPhase('picking');
              setSelectedTime(null);
              refreshBusyTimes();
              setError(
                t("Bu saati sen ödemeni tamamlarken başka bir öğrenci aldı. Ödemen bir ders hakkına çevrildi — aşağıdan başka bir saat seçebilirsin.")
              );
            } else if (status === 'time_passed') {
              setPhase('picking');
              setSelectedTime(null);
              refreshBusyTimes();
              setError(
                t("Ödemen tamamlanana kadar seçtiğin ders saati geçti. Ödemen bir ders hakkına çevrildi — aşağıdan başka bir saat seçebilirsin.")
              );
            } else if (status === 'error') {
              setPhase('error');
            }
          }}
        />
      </SafeAreaView>
    );
  }

  if (phase === 'success') {
    return (
      <SafeAreaView style={[styles.screen, styles.centered, { paddingHorizontal: 32 }]}>
        <View style={styles.successIcon}>
          <Text style={styles.successIconText}>✓</Text>
        </View>
        <Text style={styles.successTitle}>{t("Rezervasyon tamamlandı!")}</Text>
        <Text style={styles.successSubtitle}>
          {t("{0} ile {1} · {2}", shortDisplayName(teacher.name), selectedWhen?.dateLabel, selectedWhen?.timeRange ?? '')}
        </Text>
        {creditApplied && <Text style={styles.creditNote}>{t("Ders hakkınla ödeme yapılmadan tamamlandı.")}</Text>}
        <View style={{ width: '100%', marginTop: 28 }}>
          <Button label={t("Derslerime Git")} onPress={() => router.dismissTo('/(tabs)/lessons')} />
        </View>
      </SafeAreaView>
    );
  }

  if (phase === 'error') {
    return (
      <SafeAreaView style={[styles.screen, styles.centered, { paddingHorizontal: 32 }]}>
        <Text style={styles.successTitle}>{t("Bir sorun çıktı")}</Text>
        <Text style={styles.successSubtitle}>
          {t("Ödemen alındı ama rezervasyon oluşturulurken bir sorun çıktı. Lütfen bizimle iletişime geç, ödemenle ilgileneceğiz.")}</Text>
        <View style={{ width: '100%', marginTop: 28 }}>
          <Button label={t("Geri Dön")} variant="outline" onPress={() => router.back()} />
        </View>
      </SafeAreaView>
    );
  }

  // open times of the chosen day, grouped by the viewer's own part of day
  const groups = (() => {
    if (!selectedDateInfo) return [];
    const parts: { key: string; label: string; items: { time: string; start: string; end: string }[] }[] = [
      { key: 'morning', label: t("Öğleden önce"), items: [] },
      { key: 'noon', label: t("Öğleden sonra"), items: [] },
      { key: 'evening', label: t("Akşam"), items: [] },
      { key: 'night', label: t("Gece"), items: [] },
    ];
    for (const slot of slots) {
      if (!slot.available) continue;
      const range = whenForViewer(selectedDateInfo.key, slot.time)?.timeRange ?? slot.time;
      const [start, end = ''] = range.split(/\s*[–-]\s*/);
      const hour = Number(start.slice(0, 2));
      const part = hour >= 6 && hour < 12 ? 0 : hour >= 12 && hour < 17 ? 1 : hour >= 17 ? 2 : 3;
      parts[part].items.push({ time: slot.time, start, end });
    }
    return parts.filter((g) => g.items.length > 0);
  })();
  // the tab on show: the one picked by hand, else the one holding the picked time, else the first
  const activePart = groups.find((g) => g.key === partKey) ?? groups.find((g) => g.items.some((it) => it.time === selectedTime)) ?? groups[0];
  const anyOpenDay = Object.values(openDays).some(Boolean);
  // three across, 8 apart, inside the 16-wide margins
  const chipWidth = Math.floor((Math.min(screenWidth, 560) - 32 - 16) / 3);
  const ctaLabel = coversAll
    ? t("Rezervasyonu tamamla")
    : coverage
      ? t("Farkı öde ({0})", formatMoney(coverage.topUp))
      : `${t("Ödemeye geç")} · ${formatMoney(price)}`;
  const barWhen = lastWhen.current;

  return (
    <SafeAreaView style={styles.page} edges={['top']}>
      <View style={styles.head}>
        <Pressable
          onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          style={styles.headBtn}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={t("Geri")}
        >
          <Ionicons name="arrow-back" size={24} color={INK} />
        </Pressable>
        <View style={styles.headText}>
          <Text style={styles.headTitle} numberOfLines={1}>
            {lessonTypeLabel(type)}
          </Text>
          <Animated.View style={[styles.pill, { transform: [{ scale: pillPop }] }]}>
            <Text style={styles.pillText} numberOfLines={1}>
              {t("{0} · {1} dk · ₺{2}", shortDisplayName(teacher.name), minutes, price)}
            </Text>
          </Animated.View>
        </View>
        <View style={styles.headBtn} />
      </View>

      {/* automaticallyAdjustKeyboardInsets: on iPhone the keyboard otherwise
          covers the phone / T.C. kimlik fields at the bottom of the summary */}
      {/* Android draws edge to edge: the window isn't resized for the keyboard,
          so the fields at the bottom would sit under it (iPhone: automaticallyAdjustKeyboardInsets) */}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'android' ? 'padding' : undefined}>
        <ScrollView
          ref={scrollRef}
          style={styles.list}
          contentContainerStyle={[styles.content, { paddingBottom: barShown ? barHeight + 24 : 32 }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          {blockedByTeacher && (
            <Text style={styles.notice}>
              {t("Bu öğretmen seni engelledi. Artık ona mesaj gönderemez ya da onunla yeni bir ders rezervasyonu yapamazsın.")}
            </Text>
          )}
          {teacherAccount && (
            <Text style={styles.notice}>{t("Ders rezervasyonu öğrenci hesabıyla yapılır. Öğretmen hesabınla ders alamazsın.")}</Text>
          )}

          {trialTakenNotice && (
            <Text style={styles.notice}>
              {t("Bu öğretmenle daha önce deneme dersi aldın, bu yüzden bu rezervasyon normal ders olarak yapılacak. Deneme dersi her öğretmenle bir kez alınabilir.")}</Text>
          )}

          {type === 'trial' && (
            <DurationTiles
              minutes={trialMinutes}
              lessonPrice={Number(teacher.price)}
              onChange={(m) => {
                setTrialMinutes(m);
                setError('');
              }}
            />
          )}

          <CalendarCard days={dateOptions} openDays={openDays} selected={selectedDate} onPick={pickDate} />

          <View style={styles.tz}>
            <Ionicons name="globe-outline" size={16} color={colors.muted} />
            <Text style={styles.tzText}>{t("Saatler senin saat dilimine göre · {0}", viewerZoneLabel())}</Text>
          </View>
          {!!teacher?.minNoticeHours && (
            <View style={styles.tz}>
              <Ionicons name="time-outline" size={16} color={colors.muted} />
              <Text style={styles.tzText}>{t("Bu öğretmen derslerin en az {0} saat önceden alınmasını istiyor.", teacher.minNoticeHours)}</Text>
            </View>
          )}

          {selectedDateInfo ? (
            activePart ? (
              <>
                <PartTabs key={selectedDateInfo.key} parts={groups} active={activePart.key} onPick={setPartKey} />
                <TimeChips
                  key={`${selectedDateInfo.key}-${activePart.key}`}
                  items={activePart.items}
                  selected={selectedTime}
                  width={chipWidth}
                  onPick={(time) => {
                    select();
                    setSelectedTime(time);
                    setError('');
                  }}
                />
              </>
            ) : (
              <Text style={styles.emptyHint}>{t("Bu gün boş saat yok. Başka bir gün seç.")}</Text>
            )
          ) : (
            !anyOpenDay && <Text style={styles.emptyHint}>{t("Önümüzdeki günlerde boş saat yok.")}</Text>
          )}

          {selectedDate && selectedTime && (
            <View style={styles.confirmBox}>
              <Text style={styles.boxTitle}>{t("Özet")}</Text>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>{t("Tarih")}</Text>
                <Text style={styles.summaryValue}>{selectedWhen?.dateLabel}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>{t("Saat")}</Text>
                <Text style={styles.summaryValue}>{selectedWhen?.timeRange}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>{t("Ücret")}</Text>
                <Text style={styles.summaryValue}>{formatMoney(price)}</Text>
              </View>
              {coverage && (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>{t("Ders hakkınla")}</Text>
                  <Text style={[styles.summaryValue, { color: colors.goldText }]}>
                    {coversAll ? t("Ücretsiz") : `−${formatMoney(coverage.credit.value ?? 0)}`}
                  </Text>
                </View>
              )}
              {coverage && !coversAll && (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>{t("Kartla ödenecek fark")}</Text>
                  <Text style={styles.summaryValue}>{formatMoney(coverage.topUp)}</Text>
                </View>
              )}

              {coverage && !coversAll && (
                <Text style={styles.creditNote}>
                  {t("Ders hakkın {0} değerinde, bu ders {1}. Ders hakkın {2} kısmını karşılıyor, kalan {3} kartla ödenir.", formatMoney(coverage.credit.value ?? 0), formatMoney(price), formatMoney(coverage.credit.value ?? 0), formatMoney(coverage.topUp))}</Text>
              )}
              {coversAll ? (
                <>
                  <Text style={styles.creditNote}>{t("Kart bilgisi gerekmiyor, ders hakkınla rezervasyon tamamlanacak.")}</Text>
                  {!!coverage && coverage.leftover > 0 && (
                    <Text style={styles.creditNote}>
                      {t("Bu ders hakkı {0} değerinde, bu ders {1}. Ders hakkın dersi tamamen karşılıyor; aradaki {2} iade edilmez.", formatMoney(coverage.credit.value ?? 0), formatMoney(price), formatMoney(coverage.leftover))}</Text>
                  )}
                </>
              ) : (
                <>
                  <View style={styles.field}>
                    <Text style={styles.label}>{t("Telefon")}</Text>
                    <TextInput
                      value={phone}
                      onChangeText={setPhone}
                      placeholder={t("05XX XXX XX XX")}
                      placeholderTextColor={colors.faint}
                      keyboardType="phone-pad"
                      style={styles.input}
                    />
                  </View>
                  <View style={styles.field}>
                    <Text style={styles.label}>{t("T.C. Kimlik No")}</Text>
                    <TextInput
                      value={identityNumber}
                      onChangeText={setIdentityNumber}
                      placeholder={t("11 haneli kimlik numaran")}
                      placeholderTextColor={colors.faint}
                      keyboardType="number-pad"
                      maxLength={11}
                      style={styles.input}
                    />
                  </View>
                  <PayerConsent checked={payerConsent} onChange={setPayerConsent} />
                  <WithdrawalConsent checked={withdrawalConsent} onChange={setWithdrawalConsent} />
                </>
              )}

              {!!error && <Text style={styles.error}>{error}</Text>}
            </View>
          )}
          {!!error && !(selectedDate && selectedTime) && <Text style={styles.error}>{error}</Text>}
        </ScrollView>
      </KeyboardAvoidingView>

      <Animated.View
        onLayout={(e) => setBarHeight(e.nativeEvent.layout.height)}
        pointerEvents={barShown ? 'auto' : 'none'}
        style={[
          styles.bar,
          { paddingBottom: Math.max(insets.bottom, 16) },
          { transform: [{ translateY: barIn.interpolate({ inputRange: [0, 1], outputRange: [barHeight + 30, 0] }) }] },
        ]}
      >
        {!!barWhen && (
          <Text style={styles.barWhen} numberOfLines={1}>
            <Text style={styles.barWhenStrong}>{barWhen.dateLabel}</Text> · {barWhen.timeRange} · {t("{0} dk", minutes)}
          </Text>
        )}
        {cannotBook ? (
          <View style={[styles.go, styles.goIdle]}>
            <Text style={styles.goIdleText}>{t("Rezervasyon yapılamaz")}</Text>
          </View>
        ) : (
          <Pressable
            onPress={handleConfirm}
            disabled={submitting || !barShown}
            style={({ pressed }) => [styles.go, { opacity: submitting ? 0.7 : pressed ? 0.88 : 1 }]}
            accessibilityRole="button"
          >
            {submitting ? (
              <ActivityIndicator color="#ffffff" />
            ) : (
              <Text style={styles.goText} numberOfLines={1} adjustsFontSizeToFit>
                {ctaLabel}
              </Text>
            )}
          </Pressable>
        )}
      </Animated.View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  // the picker: white from the top, under a header with a hairline
  page: { flex: 1, backgroundColor: '#ffffff' },
  list: { flex: 1 },
  centered: { alignItems: 'center', justifyContent: 'center' },
  notFound: { fontFamily: fonts.body, color: colors.muted, textAlign: 'center', marginTop: 60 },
  content: { paddingHorizontal: 16, paddingTop: 16 },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingTop: 2,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: HAIR,
  },
  headBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headText: { flex: 1, alignItems: 'center', paddingHorizontal: 4 },
  headTitle: { fontFamily: fonts.tight, fontSize: 19, letterSpacing: -0.4, color: INK },
  pill: { marginTop: 5, paddingVertical: 3, paddingHorizontal: 10, borderRadius: 8, backgroundColor: colors.champagne, maxWidth: '100%' },
  pillText: { fontFamily: fonts.bodyBold, fontSize: 12.5, color: colors.champagneText },
  backBtn: { paddingVertical: 4 },
  backText: { fontFamily: fonts.bodySemibold, fontSize: 14, color: colors.ink },
  notice: {
    fontFamily: fonts.bodyMedium,
    fontSize: 13,
    color: colors.goldText,
    backgroundColor: colors.goldSoft,
    borderRadius: radius.md,
    padding: 12,
    marginBottom: 12,
    lineHeight: 19,
  },
  tz: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14 },
  tzText: { flex: 1, fontFamily: fonts.body, fontSize: 13.5, color: colors.muted },
  emptyHint: { fontFamily: fonts.body, fontSize: 14.5, color: colors.muted, paddingVertical: 26, lineHeight: 21 },
  confirmBox: { borderWidth: 1, borderColor: HAIR, backgroundColor: colors.panel, borderRadius: 8, padding: 16, marginTop: 20 },
  boxTitle: { fontFamily: fonts.tight, fontSize: 17, letterSpacing: -0.3, color: INK, marginBottom: 6 },
  summaryRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 7 },
  summaryLabel: { fontFamily: fonts.body, fontSize: 13.5, color: colors.muted },
  summaryValue: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: colors.ink },
  creditNote: { fontFamily: fonts.bodyMedium, fontSize: 12.5, color: colors.goldText, marginTop: 8, lineHeight: 18, textAlign: 'left' },
  field: { marginTop: 14 },
  label: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.ink, marginBottom: 6 },
  input: {
    height: 48,
    borderRadius: 6,
    backgroundColor: colors.champagne,
    paddingHorizontal: 14,
    fontFamily: fonts.body,
    fontSize: 14.5,
    color: colors.ink,
  },
  error: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.error, marginTop: 12, lineHeight: 18 },
  // slides up from below once a time is picked
  bar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 14,
    gap: 10,
    backgroundColor: '#ffffff',
    borderTopWidth: 1,
    borderTopColor: HAIR,
  },
  barWhen: { fontFamily: fonts.body, fontSize: 14, color: colors.muted },
  barWhenStrong: { fontFamily: fonts.bodySemibold, color: INK },
  go: { height: 52, borderRadius: 6, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  goText: { fontFamily: fonts.tightSemibold, fontSize: 17, color: '#ffffff' },
  goIdle: { backgroundColor: colors.panel2 },
  goIdleText: { fontFamily: fonts.bodyBold, fontSize: 15, color: colors.faint },
  checkoutHeader: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 16, paddingVertical: 10 },
  checkoutTitle: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.ink },
  successIcon: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: colors.dark,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 20,
  },
  successIconText: { fontFamily: fonts.bodyExtraBold, fontSize: 34, color: colors.gold2 },
  successTitle: { fontFamily: fonts.display, fontSize: 21, color: colors.ink, textAlign: 'center' },
  successSubtitle: { fontFamily: fonts.body, fontSize: 14.5, color: colors.muted, textAlign: 'center', marginTop: 8, lineHeight: 21 },
});
