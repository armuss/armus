import { Ionicons } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import WebView from 'react-native-webview';

import { ScrollBand } from '../../components/Band';
import Button from '../../components/Button';
import PayerConsent from '../../components/PayerConsent';
import WithdrawalConsent from '../../components/WithdrawalConsent';
import { isValidTurkishIdentityNumber, normalizeTurkishPhone } from '../../lib/payer';
import { useAuth } from '../../lib/auth';
import {
  DAY_NAMES,
  MONTH_NAMES,
  formatLessonWhenForViewer,
  getTeacherBusyTimes,
  lessonTypeLabel,
  localDateKey,
  slotsForDate,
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
import { findMarketplaceTeacher } from '../../lib/teachers';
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
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]);
  // one trial per teacher (migration_110.sql): a student who's had theirs
  // with this teacher is switched to a regular lesson, with a notice
  const [type, setType] = useState<'trial' | 'lesson'>(typeParam === 'lesson' ? 'lesson' : 'trial');
  // migration_137.sql: a trial picked as 25 minutes on the teacher's
  // profile, at half the price; a regular lesson is always 50
  const minutes = type === 'trial' && durationParam === '25' ? 25 : 50;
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
  const dateOptions = useMemo(() => buildDateOptions(teacher?.timezone || 'Europe/Istanbul'), [teacher]);
  const [credits, setCredits] = useState<LessonCredit[]>([]);
  const [busyTimes, setBusyTimes] = useState<BusyTime[]>([]);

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
  // the red band reaches just past the week strip, wherever a notice puts it
  const [weekBottom, setWeekBottom] = useState(130);

  useEffect(() => {
    let active = true;
    findMarketplaceTeacher(id).then((t) => {
      if (!active) return;
      setTeacher(t);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [id]);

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
    () => (teacher ? pickCreditForBooking(credits, teacher.id, type, price) : null),
    [credits, teacher, type, price]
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
    // a time that has already started today can't be booked (create-payment
    // refuses it) - grey it out rather than let it fail at "Ödemeye Geç"
    const now = Date.now();
    return slotsForDate(teacher, selectedDateInfo.key, selectedDateInfo.date.getDay(), busyTimes).map((slot) => ({
      ...slot,
      available: slot.available && zonedTimeToUtc(selectedDateInfo.key, slot.time, teacher.timezone).getTime() > now,
    }));
  }, [teacher, selectedDateInfo, busyTimes]);

  // which of the bookable days have at least one open time (calendar dots)
  const openDays = useMemo(() => {
    const out: Record<string, boolean> = {};
    if (!teacher) return out;
    const now = Date.now();
    for (const d of dateOptions) {
      out[d.key] = slotsForDate(teacher, d.key, d.date.getDay(), busyTimes).some(
        (slot) => slot.available && zonedTimeToUtc(d.key, slot.time, teacher.timezone).getTime() > now
      );
    }
    return out;
  }, [teacher, busyTimes]);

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

  function pickDate(key: string) {
    setSelectedDate(key);
    setSelectedTime(null);
    setExpandedGroups([]);
    setError('');
  }

  // A trial that just completed is the moment to offer a real weekly
  // package with this same teacher instead of the plain success screen -
  // matches booking a regular lesson, which still shows the checkmark.
  // bookedType: what the booking really became (payment-callback books a
  // trial as a regular lesson when the student's trial with this teacher
  // was already taken meanwhile).
  function finishBooking(creditApplied: boolean, bookedType: string = type) {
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
    // the credit picture was read when the screen opened - if a credit got
    // used somewhere else since (another device), the card fields may be
    // hidden while the card is now needed. Re-check right before paying.
    const fresh = await getAvailableCredits(studentId);
    if (fresh) {
      const freshCoverage = pickCreditForBooking(fresh, teacher.id, type, price);
      const mode = (c: CreditCoverage | null) => (!c ? 'none' : c.topUp > 0 ? `topup-${c.topUp}` : 'full');
      if (mode(freshCoverage) !== mode(coverage)) {
        setCredits(fresh);
        setError(t("Ders hakkın bu arada kullanıldı. Devam etmek için aşağıdaki bilgileri kontrol et."));
        return;
      }
    }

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
    };

    // this lesson's checkout the student stepped back out of: opened again
    // (create-payment refuses a second one while it's open)
    const reopen = needsCard ? openCheckoutFor(studentId, params) : null;
    if (reopen) {
      checkoutParams.current = params;
      checkoutHandled.current = false;
      setCheckoutUrl(reopen);
      setPhase('checkout');
      return;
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
        <Text style={styles.notFound}>{t("Öğretmen bulunamadı.")}</Text>
        <View style={{ paddingHorizontal: 32, marginTop: 24 }}>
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
          <Button label={t("Derslerime Git")} onPress={() => router.replace('/(tabs)/lessons')} />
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
  const openCount = groups.reduce((n, g) => n + g.items.length, 0);
  const ctaLabel = coversAll
    ? t("Rezervasyonu tamamla")
    : submitting
      ? t("Yönlendiriliyor…")
      : coverage
        ? t("Farkı öde ({0})", formatMoney(coverage.topUp))
        : t("Ödemeye geç");

  return (
    <SafeAreaView style={styles.safeRed} edges={['top']}>
      {/* automaticallyAdjustKeyboardInsets: on iPhone the keyboard otherwise
          covers the phone / T.C. kimlik fields at the bottom of the summary */}
      <ScrollView
        style={styles.list}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <ScrollBand height={weekBottom - 24} fade={64} />
        <View style={styles.head}>
          <Pressable onPress={() => router.back()} style={styles.roundBtn} accessibilityLabel={t("Geri")}>
            <Ionicons name="chevron-back" size={20} color={colors.onRed} />
          </Pressable>
          <View style={styles.headText}>
            <Text style={styles.headTitle} numberOfLines={1}>
              {t("{0} ile ders", shortDisplayName(teacher.name))}</Text>
            <Text style={styles.headSub}>
              {t("{0} · {1} dk · ₺{2}", lessonTypeLabel(type), minutes, price)}</Text>
          </View>
          <View style={{ width: 40 }} />
        </View>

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

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.week}
          contentContainerStyle={styles.weekInner}
          onLayout={(e) => setWeekBottom(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}
        >
          {dateOptions.map(({ date, key }) => {
            const on = selectedDate === key;
            const open = openDays[key];
            return (
              <Pressable
                key={key}
                onPress={() => pickDate(key)}
                style={[styles.day, on && styles.dayOn]}
                accessibilityLabel={`${date.getDate()} ${MONTH_NAMES[date.getMonth()]}, ${DAY_NAMES[date.getDay()]}`}
              >
                <Text style={[styles.dayName, on && styles.dayNameOn]}>{DAY_NAMES[date.getDay()]}</Text>
                <Text style={[styles.dayNum, !open && styles.dayNumClosed, on && styles.dayNumOn]}>{date.getDate()}</Text>
                {open && <View style={styles.dayDot} />}
              </Pressable>
            );
          })}
        </ScrollView>

        {selectedDateInfo && (
          <>
            {groups.length === 0 ? (
              <View style={styles.emptyDay}>
                <Text style={styles.emptyHint}>{t("Bu gün boş saat yok. Altında nokta olan bir gün seç.")}</Text>
              </View>
            ) : (
              groups.map((g) => {
                const expanded = expandedGroups.includes(g.key);
                const shown = expanded ? g.items : g.items.slice(0, 4);
                return (
                  <View key={g.key}>
                    <View style={styles.per}>
                      <Text style={styles.perText}>{g.label}</Text>
                      <Text style={styles.perText}>{t("{0} boş saat", g.items.length)}</Text>
                    </View>
                    {shown.map((it) => {
                      const on = selectedTime === it.time;
                      return (
                        <Pressable
                          key={it.time}
                          onPress={() => {
                            setSelectedTime(it.time);
                            setError('');
                          }}
                          style={[styles.opt, on && styles.optOn]}
                        >
                          {on && (
                            <View style={styles.check}>
                              <Ionicons name="checkmark" size={14} color={colors.gold2} />
                            </View>
                          )}
                          <Text style={styles.optTime}>{it.start}</Text>
                          {!!it.end && <Text style={styles.optEnd}>{t("{0} bitiş", it.end)}</Text>}
                        </Pressable>
                      );
                    })}
                    {g.items.length > 4 && (
                      <Pressable
                        onPress={() =>
                          setExpandedGroups((prev) => (expanded ? prev.filter((k) => k !== g.key) : [...prev, g.key]))
                        }
                        style={styles.moreBtn}
                      >
                        <Text style={styles.moreText}>{expanded ? t("Daha az göster") : t("{0} saat daha", g.items.length - 4)}</Text>
                        <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={15} color={colors.muted} />
                      </Pressable>
                    )}
                  </View>
                );
              })
            )}
            {openCount > 0 && <Text style={styles.tzHint}>{t("Saatler senin saat dilimine göre.")}</Text>}
          </>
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

      <View style={[styles.bar, { paddingBottom: Math.max(insets.bottom, 16) }]}>
        {cannotBook ? (
          <View style={[styles.go, styles.goIdle]}>
            <Text style={styles.goIdleText}>{t("Rezervasyon yapılamaz")}</Text>
          </View>
        ) : selectedDate && selectedTime ? (
          <Pressable
            onPress={handleConfirm}
            disabled={submitting}
            style={({ pressed }) => [styles.go, { opacity: submitting ? 0.7 : pressed ? 0.88 : 1 }]}
          >
            {submitting ? (
              <ActivityIndicator color={colors.gold2} />
            ) : (
              <Text style={styles.goText} numberOfLines={1} adjustsFontSizeToFit>
                {selectedWhen?.dateLabel} · {selectedWhen?.time} · <Text style={styles.goGold}>{ctaLabel}</Text>
              </Text>
            )}
          </Pressable>
        ) : (
          <View style={[styles.go, styles.goIdle]}>
            <Text style={styles.goIdleText}>{openCount > 0 ? t("Bir saat seç") : t("Bir gün seç")}</Text>
          </View>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  // the picker: the status bar area is plain red, the scroll view paints the ground and carries the band
  safeRed: { flex: 1, backgroundColor: colors.red },
  list: { flex: 1, backgroundColor: colors.bg },
  centered: { alignItems: 'center', justifyContent: 'center' },
  notFound: { fontFamily: fonts.body, color: colors.muted, textAlign: 'center', marginTop: 60 },
  content: { paddingHorizontal: 16, paddingTop: 6, paddingBottom: 24 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  roundBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.16)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headText: { flex: 1, alignItems: 'center', paddingHorizontal: 8 },
  headTitle: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.onRed },
  headSub: { fontFamily: fonts.bodyMedium, fontSize: 12, color: 'rgba(255,255,255,0.8)', marginTop: 1 },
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
  week: { marginHorizontal: -16, marginBottom: 6 },
  weekInner: { paddingHorizontal: 16, gap: 6 },
  // white day tiles on the band, the picked day in cream with red figures
  day: { width: 46, alignItems: 'center', paddingTop: 8, paddingBottom: 12, borderRadius: 16, backgroundColor: colors.panel },
  dayOn: { backgroundColor: colors.cream },
  dayName: { fontFamily: fonts.bodySemibold, fontSize: 11.5, color: colors.faint },
  dayNameOn: { color: colors.red },
  dayNum: { fontFamily: fonts.displayBold, fontSize: 16, color: colors.ink, marginTop: 2 },
  dayNumClosed: { color: '#c7c7cc' },
  dayNumOn: { color: colors.red },
  dayDot: { position: 'absolute', bottom: 4, width: 5, height: 5, borderRadius: 3, backgroundColor: colors.goldDot },
  per: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 14, marginBottom: 8 },
  perText: { fontFamily: fonts.bodyBold, fontSize: 12, color: colors.faint, letterSpacing: 0.5, textTransform: 'uppercase' },
  opt: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    marginBottom: 8,
  },
  optOn: { borderColor: colors.red, borderWidth: 2, padding: 13, backgroundColor: colors.panel },
  check: { width: 24, height: 24, borderRadius: 12, backgroundColor: colors.dark, alignItems: 'center', justifyContent: 'center' },
  optTime: { fontFamily: fonts.bodyBold, fontSize: 16, color: colors.ink },
  optEnd: { marginLeft: 'auto', fontFamily: fonts.bodyMedium, fontSize: 12.5, color: colors.faint },
  moreBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingVertical: 8 },
  moreText: { fontFamily: fonts.bodyBold, fontSize: 13, color: colors.muted },
  emptyDay: { borderWidth: 1.5, borderColor: colors.champagneDeep, borderStyle: 'dashed', borderRadius: 16, padding: 16, marginTop: 14 },
  emptyHint: { fontFamily: fonts.bodySemibold, fontSize: 13.5, color: colors.faint, textAlign: 'center' },
  tzHint: { fontFamily: fonts.body, fontSize: 12, color: colors.faint, marginTop: 6 },
  confirmBox: { borderWidth: 1, borderColor: colors.border, backgroundColor: colors.panel, borderRadius: 20, padding: 16, marginTop: 16 },
  boxTitle: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.ink, marginBottom: 6 },
  summaryRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 7 },
  summaryLabel: { fontFamily: fonts.body, fontSize: 13.5, color: colors.muted },
  summaryValue: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: colors.ink },
  creditNote: { fontFamily: fonts.bodyMedium, fontSize: 12.5, color: colors.goldText, marginTop: 8, lineHeight: 18, textAlign: 'left' },
  field: { marginTop: 14 },
  label: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.ink, marginBottom: 6 },
  input: {
    height: 48,
    borderRadius: 14,
    backgroundColor: colors.panel2,
    paddingHorizontal: 14,
    fontFamily: fonts.body,
    fontSize: 14.5,
    color: colors.ink,
  },
  error: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.error, marginTop: 12, lineHeight: 18 },
  bar: { paddingHorizontal: 16, paddingTop: 10, backgroundColor: colors.bg },
  go: { height: 56, borderRadius: 18, backgroundColor: colors.dark, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  goText: { fontFamily: fonts.bodyExtraBold, fontSize: 15, color: 'rgba(255,255,255,0.8)' },
  goGold: { color: colors.onRed },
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
