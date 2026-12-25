import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ScrollBand } from '../components/Band';
import Button from '../components/Button';
import { useAuth } from '../lib/auth';
import { MONTH_NAMES, getAllBookingsForTeacher } from '../lib/bookings';
import { formatMoney } from '../lib/credits';
import {
  PAYOUT_HOLD_DAYS,
  createWithdrawalRequest,
  fetchTeacherCredits,
  fetchWithdrawalRequests,
  isValidTurkishIban,
  normalizeIban,
  parseWithdrawalAmount,
  summarizeEarnings,
  type EarningsSummary,
  type WithdrawalRequest,
} from '../lib/earnings';
import { colors, fonts, radius } from '../lib/theme';
import { getLocale, useT } from '../lib/i18n';

const STATUS_LABELS: Record<string, string> = { pending: 'Beklemede', paid: 'Ödendi', rejected: 'Reddedildi' };

function monthLabel(key: string) {
  const [year, month] = key.split('-').map(Number);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

// A teacher's earnings and withdrawal requests - the app's version of
// dashboard.html's "Finansal" tab. Earnings are an estimate at the current
// commission tier; a lesson's share becomes withdrawable 7 days after it
// ends; a request is checked and paid by hand by the ARMUS team.
export default function Earnings() {
  const t = useT();
  const { profile } = useAuth();
  const timeZone = profile?.timezone || 'Europe/Istanbul';
  const [summary, setSummary] = useState<EarningsSummary | null>(null);
  const [requests, setRequests] = useState<WithdrawalRequest[]>([]);
  const [loading, setLoading] = useState(true);

  const [amount, setAmount] = useState('');
  const [iban, setIban] = useState('');
  const [ibanName, setIbanName] = useState('');
  const [note, setNote] = useState('');
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  // the red band reaches just past the two figures at the top
  const [statsBottom, setStatsBottom] = useState(150);

  // the earlier requests couldn't be read: the balance can't take them off,
  // so no new request until they are
  const [requestsFailed, setRequestsFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // a second tap while the first request is still on its way must not send
  // a second one
  const submitting = useRef(false);

  // a teacher's screen: a student who reached it from a link saw the
  // withdrawal form
  useEffect(() => {
    if (profile && profile.role !== 'teacher') router.replace('/(tabs)');
  }, [profile?.role]);

  const load = useCallback(async () => {
    if (!profile || profile.role !== 'teacher') return;
    const [bookings, credits, withdrawals] = await Promise.all([
      getAllBookingsForTeacher(profile.id),
      fetchTeacherCredits(profile.id),
      fetchWithdrawalRequests(profile.id),
    ]);
    // without the lessons or the credits the figures would be wrong (₺0 for
    // a teacher with lessons): what was on screen stays, or a retry shows
    setLoadFailed(!bookings || !credits);
    if (!bookings || !credits) {
      setLoading(false);
      return;
    }
    setRequestsFailed(withdrawals === null);
    setSummary(summarizeEarnings(bookings, credits, withdrawals || [], timeZone));
    setRequests(withdrawals || []);
    setLoading(false);
  }, [profile, timeZone]);

  useEffect(() => {
    load();
  }, [load]);

  async function submit() {
    if (!profile || !summary || submitting.current || requestsFailed) return;
    const value = parseWithdrawalAmount(amount);
    const cleanIban = normalizeIban(iban);
    if (value === null) return setStatus({ text: t("Geçerli bir tutar gir."), error: true });
    if (value > summary.withdrawableBalance) return setStatus({ text: t("Bu tutar çekilebilir bakiyenden fazla."), error: true });
    if (!isValidTurkishIban(cleanIban)) return setStatus({ text: t("Geçerli bir IBAN gir (TR ile başlayan 26 karakter)."), error: true });
    if (!ibanName.trim()) return setStatus({ text: t("Hesap sahibinin adını gir."), error: true });

    submitting.current = true;
    setSending(true);
    try {
      const result = await createWithdrawalRequest({ teacherId: profile.id, amount: value, iban: cleanIban, ibanName: ibanName.trim(), note: note.trim() });
      if (result !== 'ok') {
        setStatus({
          text:
            result === 'pending'
              ? t("Bekleyen bir para çekme talebin var. O sonuçlanınca yenisini gönderebilirsin.")
              : result === 'iban'
                ? t("Geçerli bir IBAN gir (TR ile başlayan 26 karakter).")
                : t("Talep gönderilemedi. Lütfen tekrar dene."),
          error: true,
        });
        if (result === 'pending') await load();
        return;
      }
      setStatus({ text: t("Talebin gönderildi ✓"), error: false });
      setAmount('');
      setNote('');
      // the form opens again only with the new balance: until it was re-read
      // the same money could be asked for a second time
      await load();
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  if (!loading && loadFailed && !summary) {
    return (
      <SafeAreaView style={[styles.screen, styles.centered]}>
        <View style={{ paddingHorizontal: 32, gap: 14, alignSelf: 'stretch' }}>
          <Text style={[styles.hint, { textAlign: 'center' }]}>{t("Kazançların yüklenemedi. İnternet bağlantını kontrol edip tekrar dene.")}</Text>
          <Button
            label={t("Tekrar dene")}
            onPress={() => {
              setLoading(true);
              load();
            }}
          />
          <Button label={t("Geri Dön")} variant="outline" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
        </View>
      </SafeAreaView>
    );
  }

  if (loading || !summary) {
    return (
      <SafeAreaView style={[styles.screen, styles.centered]}>
        <ActivityIndicator color={colors.red} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeRed} edges={['top']}>
      {/* automaticallyAdjustKeyboardInsets: on iPhone the keyboard otherwise
          covers the IBAN, name and note fields at the bottom of the form */}
      {/* Android draws edge to edge: the window isn't resized for the keyboard,
          so the fields at the bottom would sit under it (iPhone: automaticallyAdjustKeyboardInsets) */}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'android' ? 'padding' : undefined}>
        <ScrollView style={styles.list} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
          <ScrollBand height={statsBottom + 10} inset={20} />
          <Pressable onPress={() => router.back()} style={{ marginBottom: 12 }}>
            <Text style={styles.back}>{t("← Geri")}</Text>
          </Pressable>
          <Text style={styles.title}>{t("Kazançlarım")}</Text>

          <View style={styles.statRow} onLayout={(e) => setStatsBottom(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
            <View style={styles.statCard}>
              <Text style={styles.statValue}>{formatMoney(summary.netThisMonth)}</Text>
              <Text style={styles.statLabel}>{t("Bu ay (tahmini)")}</Text>
            </View>
            <View style={styles.statCard}>
              <Text style={styles.statValue}>%{summary.rate}</Text>
              <Text style={styles.statLabel}>{t("Komisyon · {0}", summary.range)}</Text>
            </View>
          </View>

          <View style={styles.balanceCard}>
            <Text style={styles.balanceLabel}>{t("Çekilebilir bakiye (tahmini)")}</Text>
            {/* without the earlier requests this would count money already asked for */}
            <Text style={styles.balanceValue}>{requestsFailed ? t("Yüklenemedi") : formatMoney(summary.withdrawableBalance)}</Text>
            {summary.heldNet > 0 && (
              <Text style={styles.held}>
                {t(
                  "Bekleyen: {0}. Son {1} günün derslerinden gelir, her dersin ücreti dersten {1} gün sonra çekilebilir olur{2}.",
                  formatMoney(summary.heldNet),
                  PAYOUT_HOLD_DAYS,
                  summary.nextReleaseAt
                    ? t(" (sıradaki: {0} {1})", summary.nextReleaseAt.getDate(), MONTH_NAMES[summary.nextReleaseAt.getMonth()])
                    : ''
                )}
              </Text>
            )}
            <Text style={styles.hint}>
              {t("Bu rakam, tamamlanan derslerinden şu anki komisyon oranınla hesaplanan bir tahmindir; kesin tutarı ARMUS ekibi talebini incelerken doğrular.")}</Text>
          </View>

          <Text style={styles.sectionTitle}>{t("Para çekme talebi")}</Text>
          <Text style={styles.hint}>
            {t("Kazandığın parayı IBAN'ına çekmek için bir talep gönder. ARMUS ekibi talebini inceleyip ödemeyi elden gönderir, bu yüzden işlem birkaç gün sürebilir.")}</Text>
          <Text style={styles.label}>{t("Çekmek istediğin tutar (₺)")}</Text>
          <TextInput value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder="0" placeholderTextColor={colors.faint} style={styles.input} />
          <Text style={styles.label}>{t("IBAN")}</Text>
          <TextInput value={iban} onChangeText={setIban} autoCapitalize="characters" placeholder={t("TR..")} placeholderTextColor={colors.faint} style={styles.input} />
          <Text style={styles.label}>{t("Hesap sahibinin adı soyadı")}</Text>
          <TextInput value={ibanName} onChangeText={setIbanName} placeholder={t("Ad Soyad")} placeholderTextColor={colors.faint} style={styles.input} />
          <Text style={styles.label}>{t("Not (isteğe bağlı)")}</Text>
          <TextInput value={note} onChangeText={setNote} placeholder="" placeholderTextColor={colors.faint} style={styles.input} />
          {status && <Text style={[styles.status, status.error && { color: colors.error }]}>{status.text}</Text>}
          {requestsFailed && (
            <Text style={[styles.status, { color: colors.error }]}>
              {t("Önceki para çekme taleplerin yüklenemedi, bu yüzden bakiyen şu anda kesin değil. Lütfen tekrar dene.")}
            </Text>
          )}
          <View style={{ marginTop: 14 }}>
            {requestsFailed ? (
              <Button label={t("Tekrar dene")} variant="outline" onPress={load} />
            ) : (
              <Button label={t("Talep Gönder")} onPress={submit} loading={sending} disabled={summary.withdrawableBalance <= 0} />
            )}
          </View>

          <Text style={styles.sectionTitle}>{t("Geçmiş talepler")}</Text>
          {requests.length === 0 ? (
            <Text style={styles.hint}>{t("Henüz bir para çekme talebin yok.")}</Text>
          ) : (
            requests.map((r) => (
              <View key={r.id} style={styles.row}>
                <Text style={styles.rowText}>{new Date(r.requested_at).toLocaleDateString(getLocale())}</Text>
                <Text style={styles.rowStrong}>{formatMoney(r.amount)}</Text>
                <Text style={[styles.badge, r.status === 'paid' && styles.badgePaid, r.status === 'rejected' && styles.badgeRejected]}>
                  {t(STATUS_LABELS[r.status] || r.status)}
                </Text>
              </View>
            ))
          )}

          <Text style={styles.sectionTitle}>{t("Aylık kazanç")}</Text>
          {summary.months.length === 0 ? (
            <Text style={styles.hint}>{t("Tamamlanan dersin olduğunda burada aylara göre görünecek.")}</Text>
          ) : (
            summary.months.map((m) => (
              <View key={m.key} style={styles.row}>
                <Text style={styles.rowText}>{monthLabel(m.key)}</Text>
                <Text style={styles.rowText}>{t("{0} ders", m.count)}</Text>
                <Text style={styles.rowStrong}>{formatMoney(m.net)}</Text>
              </View>
            ))
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  // the status bar area is plain red; the scroll view paints the ground and carries the band
  safeRed: { flex: 1, backgroundColor: colors.header },
  list: { flex: 1, backgroundColor: colors.bg },
  centered: { alignItems: 'center', justifyContent: 'center' },
  content: { paddingHorizontal: 20, paddingTop: 8, paddingBottom: 40 },
  back: { fontFamily: fonts.bodySemibold, fontSize: 13.5, color: colors.muted },
  title: { fontFamily: fonts.display, fontSize: 24, color: colors.ink, letterSpacing: -0.5, marginBottom: 16 },
  statRow: { flexDirection: 'row', gap: 10, marginBottom: 22 },
  // the two figures at the top: white tiles with a hairline
  statCard: {
    flex: 1,
    backgroundColor: colors.panel,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingVertical: 14,
    paddingHorizontal: 8,
    alignItems: 'center',
  },
  statValue: { fontFamily: fonts.displayBold, fontSize: 18, color: colors.ink },
  statLabel: { fontFamily: fonts.body, fontSize: 11, color: colors.muted, marginTop: 3, textAlign: 'center' },
  balanceCard: { backgroundColor: colors.panel, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.champagneDeep, padding: 16, gap: 6 },
  balanceLabel: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.muted },
  balanceValue: { fontFamily: fonts.display, fontSize: 28, color: colors.navy },
  held: { fontFamily: fonts.bodySemibold, fontSize: 12.5, lineHeight: 18, color: colors.goldText },
  hint: { fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: colors.muted },
  sectionTitle: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.ink, marginTop: 26, marginBottom: 8 },
  label: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.ink, marginTop: 14, marginBottom: 6 },
  input: {
    height: 48,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    paddingHorizontal: 14,
    backgroundColor: colors.panel,
    fontFamily: fonts.body,
    fontSize: 14.5,
    color: colors.ink,
  },
  status: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.success, marginTop: 10 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSoft,
    gap: 10,
  },
  rowText: { fontFamily: fonts.body, fontSize: 13, color: colors.muted },
  rowStrong: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: colors.ink },
  badge: {
    fontFamily: fonts.bodyBold,
    fontSize: 11,
    color: colors.goldText,
    backgroundColor: colors.goldPale,
    borderRadius: radius.pill,
    paddingHorizontal: 9,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  badgePaid: { color: colors.petrol, backgroundColor: colors.petrolSoft },
  badgeRejected: { color: colors.error, backgroundColor: '#fbeceb' },
});
