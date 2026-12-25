import Ionicons from '@expo/vector-icons/Ionicons';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import WebView from 'react-native-webview';

import { select, success } from '../../lib/haptics';
import { ScrollBand } from '../../components/Band';
import Button from '../../components/Button';
import PayerConsent from '../../components/PayerConsent';
import WithdrawalConsent from '../../components/WithdrawalConsent';
import { formatLessonWhenForViewer } from '../../lib/bookings';
import { isValidTurkishIdentityNumber, normalizeTurkishPhone } from '../../lib/payer';
import { shortDisplayName } from '../../lib/displayName';
import { useAuth } from '../../lib/auth';
import { formatMoney } from '../../lib/credits';
import {
  createPayment,
  forgetCheckout,
  openCheckoutFor,
  parsePaymentRedirect,
  rememberCheckout,
  type CreatePaymentParams,
} from '../../lib/payments';
import { loadMarketplaceTeacher } from '../../lib/teachers';
import type { Teacher } from '../../lib/teachers-data';
import { colors, fonts, radius } from '../../lib/theme';
import { useT } from '../../lib/i18n';

const WEEKS_PER_PACKAGE = 4;

type PackageOption = {
  lessonsPerWeek: number;
  totalLessons: number;
  totalPrice: number;
};

function buildOptions(pricePerLesson: number): PackageOption[] {
  return [1, 2, 3, 4, 5].map((lessonsPerWeek) => {
    const totalLessons = lessonsPerWeek * WEEKS_PER_PACKAGE;
    return { lessonsPerWeek, totalLessons, totalPrice: totalLessons * pricePerLesson };
  });
}

type Phase = 'options' | 'confirm' | 'checkout' | 'success';

export default function PackageOffer() {
  const t = useT();
  // bookedDate / bookedTime: the trial just booked (the booking screen
  // comes here right after it)
  // bookedMinutes: 25 when that trial was the short one (migration_137.sql)
  const { teacherId, bookedDate, bookedTime, bookedMinutes } = useLocalSearchParams<{
    teacherId: string;
    bookedDate?: string;
    bookedTime?: string;
    bookedMinutes?: string;
  }>();
  const { profile } = useAuth();
  const [teacher, setTeacher] = useState<Teacher | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>('options');
  const [selected, setSelected] = useState<PackageOption | null>(null);
  const [phone, setPhone] = useState('');
  const [identityNumber, setIdentityNumber] = useState('');
  const [payerConsent, setPayerConsent] = useState(false);
  const [withdrawalConsent, setWithdrawalConsent] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // the red band reaches just past the heading block
  const [heroH, setHeroH] = useState(200);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  // a second tap while the payment is starting must not start a second one
  const confirming = useRef(false);
  // the checkout WebView reports the same redirect more than once
  const checkoutHandled = useRef(false);
  // what the open checkout page is paying for
  const checkoutParams = useRef<CreatePaymentParams | null>(null);

  useEffect(() => {
    let active = true;
    loadMarketplaceTeacher(teacherId).then((t) => {
      if (active) {
        setLoadFailed(t === 'error');
        setTeacher(t === 'error' ? null : t);
        setLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [teacherId, attempt]);

  function close() {
    // the tabs already open under this screen (replace opened a second copy)
    router.dismissTo('/(tabs)/lessons');
  }

  function pickOption(option: PackageOption) {
    select();
    setSelected(option);
    setError('');
    setPhase('confirm');
  }

  async function handleConfirm() {
    if (!teacher || !selected || submitting || confirming.current) return;

    // lessons are bought from a student account (the booking screen says the
    // same; create-payment refuses it too)
    if (profile?.role === 'teacher') {
      setError(t("Ders rezervasyonu öğrenci hesabıyla yapılır. Öğretmen hesabınla ders alamazsın."));
      return;
    }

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

    setError('');
    const params: CreatePaymentParams = {
      teacherId: teacher.id,
      teacherName: teacher.name,
      type: 'package',
      quantity: selected.totalLessons,
      price: selected.totalPrice,
      phone: normalizeTurkishPhone(phone) || phone,
      identityNumber: identityNumber.replace(/\D/g, ''),
      withdrawalConsent: withdrawalConsent,
    };
    const studentId = profile?.id || '';

    // this package's checkout the student stepped back out of: opened again
    // (create-payment refuses a second one while it's open)
    const reopen = openCheckoutFor(studentId, params);
    if (reopen) {
      checkoutParams.current = params;
      checkoutHandled.current = false;
      setCheckoutUrl(reopen);
      setPhase('checkout');
      return;
    }

    confirming.current = true;
    setSubmitting(true);
    const result = await createPayment(params).finally(() => {
      confirming.current = false;
      setSubmitting(false);
    });

    if (!result.ok) {
      setError(result.error);
      return;
    }
    if (result.bookedDirectly) {
      success();
      setPhase('success');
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
        <ActivityIndicator color={colors.ink} />
      </SafeAreaView>
    );
  }

  if (!teacher) {
    return (
      <SafeAreaView style={styles.screen}>
        {/* a student lands here right after paying for a trial: say it's
            booked even when the teacher can't be shown */}
        {!!bookedDate && !!bookedTime && <Text style={styles.notFound}>{t("Deneme dersin ayrıldı. Derslerim sayfasında görebilirsin.")}</Text>}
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
          <Button label={t("Derslerime dön")} variant="outline" onPress={close} />
        </View>
      </SafeAreaView>
    );
  }

  if (phase === 'checkout' && checkoutUrl) {
    return (
      <SafeAreaView style={styles.screen} edges={['top']}>
        <View style={styles.checkoutHeader}>
          <Pressable
            onPress={() => {
              checkoutHandled.current = true;
              setPhase('confirm');
            }}
            style={styles.iconBtn}
          >
            <Text style={styles.iconBtnText}>{t("← Vazgeç")}</Text>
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
              success();
              setPhase('success');
            } else if (status === 'failed') {
              setPhase('confirm');
              setError(t("Ödeme tamamlanmadı ya da iptal edildi."));
            } else if (status === 'error') {
              setError(t("Ödemen alındı ama paket tanımlanırken bir sorun çıktı. Lütfen bizimle iletişime geç."));
              setPhase('confirm');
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
        <Text style={styles.successTitle}>{t("Paketin hazır!")}</Text>
        <Text style={styles.successSubtitle}>
          {t("{0} ders hakkın {1} için tanımlandı — istediğin zaman rezervasyon yapabilirsin.", selected?.totalLessons, shortDisplayName(teacher.name))}</Text>
        <View style={{ width: '100%', marginTop: 28 }}>
          <Button label={t("Derslerime Git")} onPress={close} />
        </View>
      </SafeAreaView>
    );
  }

  if (phase === 'confirm' && selected) {
    return (
      <SafeAreaView style={styles.screen} edges={['top']}>
        <View style={styles.topBar}>
          <Pressable onPress={() => setPhase('options')} style={styles.iconBtn}>
            <Text style={styles.iconBtnText}>{t("← Geri")}</Text>
          </Pressable>
        </View>
        {/* automaticallyAdjustKeyboardInsets: on iPhone the keyboard otherwise
            covers the T.C. kimlik field and the pay button */}
        {/* Android draws edge to edge: the window isn't resized for the keyboard,
            so the fields at the bottom would sit under it (iPhone: automaticallyAdjustKeyboardInsets) */}
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'android' ? 'padding' : undefined}>
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
            <Text style={styles.sectionTitle}>{t("Özet")}</Text>
            <View style={styles.confirmBox}>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>{t("Öğretmen")}</Text>
                <Text style={styles.summaryValue}>{shortDisplayName(teacher.name)}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>{t("Paket")}</Text>
                <Text style={styles.summaryValue}>{t("{0} ders / hafta", selected.lessonsPerWeek)}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>{t("Toplam ders")}</Text>
                <Text style={styles.summaryValue}>{selected.totalLessons}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>{t("Tutar")}</Text>
                <Text style={styles.summaryValue}>{formatMoney(selected.totalPrice)}</Text>
              </View>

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

              {!!error && <Text style={styles.error}>{error}</Text>}

              <Button
                label={submitting ? t("Yönlendiriliyor…") : t("Ödemeye Geç")}
                onPress={handleConfirm}
                loading={submitting}
              />
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  const options = buildOptions(teacher.price);
  const booked =
    bookedDate && bookedTime ? formatLessonWhenForViewer({ date: bookedDate, time: bookedTime, teacherTimezone: teacher.timezone, durationMinutes: bookedMinutes === '25' ? 25 : 50 }) : null;

  return (
    <SafeAreaView style={styles.safeRed} edges={['top']}>
      <ScrollView style={styles.list} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <ScrollBand height={heroH + 6} inset={20} />
      <View style={styles.hero} onLayout={(e) => setHeroH(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
        <View style={styles.heroTopBar}>
          <Pressable onPress={() => router.back()} style={styles.iconBtn}>
            <Text style={styles.iconBtnTextLight}>←</Text>
          </Pressable>
          <Pressable onPress={close} style={styles.iconBtn}>
            <Text style={styles.iconBtnTextLight}>✕</Text>
          </Pressable>
        </View>
        {booked && (
          <View style={styles.bookedNote}>
            <Ionicons name="checkmark-circle" size={16} color={colors.red} />
            <Text style={styles.bookedNoteText}>
              {t("Deneme dersin ayrıldı: {0} · {1}", booked.dateLabel, booked.timeRange)}
            </Text>
          </View>
        )}
        <View style={styles.heroIcon}>
          <Ionicons name="trending-up" size={22} color={colors.red} />
        </View>
        <Text style={styles.heroTitle}>{t("Gelişimin burada başlıyor!")}</Text>
        <Text style={styles.subtitle}>
          {t("{0} ile haftalık ders paketini seç. Fiyatlar 50 dakikalık standart dersi kapsar — tüm ders hakların istediğin zaman kullanılabilir, otomatik yenilenmez.", shortDisplayName(teacher.name))}</Text>
      </View>

        {options.map((option) => (
          <Pressable key={option.lessonsPerWeek} onPress={() => pickOption(option)} style={styles.optionCard}>
            <Text style={styles.optionTitle}>
              {t("{0} ders", option.lessonsPerWeek)} <Text style={styles.optionTitleUnit}>{t("/ hafta")}</Text>
            </Text>
            <Text style={styles.optionMeta}>
              {option.totalLessons} {t(" ders x ₺")}{teacher.price} · {WEEKS_PER_PACKAGE} {t(" haftada bir")}{' '}
              <Text style={styles.optionMetaBold}>{formatMoney(option.totalPrice)}</Text>
            </Text>
            {option.lessonsPerWeek === 3 && (
              <View style={styles.popularBadge}>
                <Text style={styles.popularBadgeText}>{t("Popüler")}</Text>
              </View>
            )}
          </Pressable>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  // the package list: the status bar area is plain red, the scroll view paints the ground and carries the band
  safeRed: { flex: 1, backgroundColor: colors.header },
  list: { flex: 1, backgroundColor: colors.bg },
  centered: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  notFound: {
    fontFamily: fonts.body,
    color: colors.muted,
    textAlign: 'center',
    marginTop: 60,
  },
  // the heading sits straight on the red band
  hero: {
    paddingBottom: 18,
  },
  heroTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  iconBtn: {
    padding: 4,
  },
  iconBtnText: {
    fontFamily: fonts.bodySemibold,
    fontSize: 13.5,
    color: colors.muted,
  },
  iconBtnTextLight: {
    fontSize: 20,
    color: colors.ink,
  },
  bookedNote: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    alignSelf: 'flex-start',
    backgroundColor: colors.redSoft,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 14,
  },
  bookedNoteText: {
    flexShrink: 1,
    fontFamily: fonts.bodyBold,
    fontSize: 13,
    color: colors.red,
  },
  heroIcon: {
    width: 44,
    height: 44,
    borderRadius: 6,
    backgroundColor: colors.redSoft,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  heroTitle: {
    fontFamily: fonts.displayBlack,
    fontSize: 24,
    lineHeight: 30,
    color: colors.ink,
    letterSpacing: -0.5,
  },
  content: {
    paddingHorizontal: 20,
    paddingTop: 6,
    paddingBottom: 40,
  },
  subtitle: {
    fontFamily: fonts.body,
    fontSize: 14,
    color: colors.muted,
    lineHeight: 20,
    marginTop: 10,
  },
  optionCard: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    padding: 18,
    marginBottom: 14,
  },
  optionTitle: {
    fontFamily: fonts.displayBlack,
    fontSize: 20,
    color: colors.ink,
  },
  optionTitleUnit: {
    fontFamily: fonts.body,
    fontSize: 15,
    color: colors.muted,
  },
  optionMeta: {
    fontFamily: fonts.body,
    fontSize: 13.5,
    color: colors.muted,
    marginTop: 8,
  },
  optionMetaBold: {
    fontFamily: fonts.bodyExtraBold,
    color: colors.ink,
  },
  popularBadge: {
    alignSelf: 'flex-start',
    backgroundColor: colors.red,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 5,
    marginTop: 12,
  },
  popularBadgeText: {
    fontFamily: fonts.bodyBold,
    fontSize: 12,
    color: colors.onRed,
  },
  topBar: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 4,
  },
  sectionTitle: {
    fontFamily: fonts.bodyExtraBold,
    fontSize: 16,
    color: colors.ink,
    marginBottom: 12,
  },
  confirmBox: {
    backgroundColor: colors.panel,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.borderSoft,
    padding: 16,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 7,
  },
  summaryLabel: {
    fontFamily: fonts.bodyMedium,
    fontSize: 13.5,
    color: colors.muted,
  },
  summaryValue: {
    fontFamily: fonts.bodySemibold,
    fontSize: 13.5,
    color: colors.ink,
  },
  field: {
    marginTop: 14,
    marginBottom: 4,
  },
  label: {
    fontFamily: fonts.bodySemibold,
    fontSize: 12.5,
    color: colors.ink,
    marginBottom: 8,
  },
  input: {
    height: 48,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    paddingHorizontal: 14,
    fontFamily: fonts.body,
    fontSize: 14.5,
    color: colors.ink,
    backgroundColor: colors.bg,
  },
  error: {
    fontFamily: fonts.bodyMedium,
    fontSize: 12.5,
    color: colors.error,
    marginTop: 14,
    marginBottom: 4,
  },
  checkoutHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSoft,
  },
  checkoutTitle: {
    fontFamily: fonts.bodyExtraBold,
    fontSize: 15,
    color: colors.ink,
  },
  successIcon: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: colors.gold3,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 20,
  },
  successIconText: {
    fontSize: 32,
    color: colors.onGold,
    fontFamily: fonts.bodyExtraBold,
  },
  successTitle: {
    fontFamily: fonts.displayBlack,
    fontSize: 22,
    color: colors.ink,
    textAlign: 'center',
    marginBottom: 10,
  },
  successSubtitle: {
    fontFamily: fonts.body,
    fontSize: 14,
    color: colors.muted,
    textAlign: 'center',
    lineHeight: 20,
  },
});
