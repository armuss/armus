import Ionicons from '@expo/vector-icons/Ionicons';
import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { select } from '../../lib/haptics';
import { allTimeSlots } from '../../lib/bookings';
import { useAuth } from '../../lib/auth';
import { confirmAsync } from '../../lib/dialogs';
import { updateOwnProfile } from '../../lib/profile';
import { supabase } from '../../lib/supabase';
import Band, { ScrollBand, useBandFit } from '../../components/Band';
import { colors, fonts } from '../../lib/theme';
import { useT } from '../../lib/i18n';

// [label, JS getDay() index] - Monday-first for display, but keyed by the
// real day-of-week index everywhere else (booking.html, marketplace.js).
const DAY_COLUMNS: [string, number][] = [
  ['Pzt', 1],
  ['Sal', 2],
  ['Çar', 3],
  ['Per', 4],
  ['Cum', 5],
  ['Cmt', 6],
  ['Paz', 0],
];

const ALL_SLOTS = allTimeSlots();
const WEEKDAYS = [1, 2, 3, 4, 5];

export default function Availability() {
  const t = useT();
  // the red band reaches past the header however tall it grows
  const [bandH, bandLayout] = useBandFit(150);
  const { profile, refreshProfile } = useAuth();
  const [loading, setLoading] = useState(true);
  const [openDay, setOpenDay] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [weekSlots, setWeekSlots] = useState<Record<number, string[]>>({});
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<'' | 'saved' | 'failed'>('');
  // the schedule couldn't be read: never show it as empty (saving that
  // would wipe the real one)
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // migration_144.sql: how far ahead students must book (12 or 24 hours),
  // saved on tap
  const savedNotice = profile?.min_booking_notice_hours === 24 ? 24 : 12;
  const [notice, setNotice] = useState<12 | 24 | null>(null);
  const [noticeFailed, setNoticeFailed] = useState(false);
  const shownNotice = notice ?? savedNotice;
  // unsaved edits survive a visit to another tab (coming back used to
  // re-read the saved schedule over them without a word)
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const profileId = profile?.id;

  useFocusEffect(
    useCallback(() => {
      if (!profileId || dirtyRef.current) return;
      let active = true;
      setLoading(true);
      setLoadFailed(false);
      supabase
        .from('profiles')
        .select('availability_dates, weekly_availability')
        .eq('id', profileId)
        .single()
        .then(({ data, error }) => {
          if (!active) return;
          if (error || !data) {
            setLoadFailed(true);
            setLoading(false);
            return;
          }
          // the same precedence as booking and dashboard.html's editor:
          // availability_dates once the teacher has saved it (_set),
          // otherwise the weekly_availability from their application -
          // reading only availability_dates showed a teacher who never
          // saved here every day "closed" while students could book those
          // hours, and the first save then wiped them
          const dates = data.availability_dates as Record<string, unknown> | null;
          const weekly = data.weekly_availability as unknown[] | null;
          const hasDates = !!dates && dates._set === true;
          const next: Record<number, string[]> = {};
          DAY_COLUMNS.forEach(([, dayIdx]) => {
            const raw = hasDates ? dates![String(dayIdx)] : Array.isArray(weekly) ? weekly[dayIdx] : null;
            next[dayIdx] = Array.isArray(raw) ? (raw as string[]).filter((s) => ALL_SLOTS.includes(s)).sort() : [];
          });
          setWeekSlots(next);
          setDirty(false);
          setLoading(false);
        });
      return () => {
        active = false;
      };
    }, [profileId, reloadKey])
  );

  function edit(updater: (prev: Record<number, string[]>) => Record<number, string[]>) {
    setStatus('');
    setDirty(true);
    setWeekSlots(updater);
  }

  function toggleSlot(day: number, time: string) {
    select();
    edit((prev) => {
      const current = prev[day] || [];
      const next = current.includes(time) ? current.filter((t) => t !== time) : [...current, time].sort();
      return { ...prev, [day]: next };
    });
  }

  // a preset adds its hours to the days it covers (nothing is removed)
  function applyPreset(days: number[], from: string, lastStart: string) {
    const add = ALL_SLOTS.filter((t) => t >= from && t <= lastStart);
    edit((prev) => {
      const next = { ...prev };
      days.forEach((d) => {
        next[d] = Array.from(new Set([...(prev[d] || []), ...add])).sort();
      });
      return next;
    });
  }

  async function clearAll() {
    if (!(await confirmAsync(t("Programı temizle"), t("Bütün günlerdeki saatler kaldırılsın mı? Kaydetmeden önce geri alabilirsin."), t("Temizle"), true))) return;
    edit(() => Object.fromEntries(DAY_COLUMNS.map(([, d]) => [d, []])));
  }

  async function pickNotice(hours: 12 | 24) {
    if (hours === shownNotice) return;
    select();
    const before = shownNotice;
    setNotice(hours);
    setNoticeFailed(false);
    const ok = await updateOwnProfile({ min_booking_notice_hours: hours });
    if (!ok) {
      setNotice(before);
      setNoticeFailed(true);
      return;
    }
    refreshProfile().catch(() => {});
  }

  async function handleSave() {
    if (saving) return;
    setSaving(true);
    // _set:true marks this as a real, deliberate save - without it, a
    // teacher who manages their schedule only from the app would have it
    // silently ignored everywhere availability is read (both here and on
    // the web app), which checks this same sentinel rather than just
    // "does the object have any keys" (availability_dates defaults to
    // '{}' for every profile, so an empty save and "never touched" are
    // otherwise indistinguishable - see bookings.js's armusSlotsForDate
    // for the full history of that bug). Mirrors dashboard.html's save
    // handler exactly.
    const cleaned: Record<string, string[] | boolean> = { _set: true };
    DAY_COLUMNS.forEach(([, dayIdx]) => {
      const slots = weekSlots[dayIdx] || [];
      if (slots.length) cleaned[String(dayIdx)] = slots;
    });

    const ok = await updateOwnProfile({ availability_dates: cleaned });
    setSaving(false);
    if (ok) setDirty(false);
    setStatus(ok ? 'saved' : 'failed');
  }

  // translated as it's drawn (comparing a translated text to the Turkish
  // one showed a successful save with the error icon in English)
  const statusText = status === 'saved' ? t("Kaydedildi") : status === 'failed' ? t("Kaydedilemedi, tekrar dene") : '';

  if (loading || loadFailed) {
    return (
      <View style={styles.screen}>
        <Band height={150} />
        <SafeAreaView style={[styles.safe, styles.centered]}>
          {loading ? (
            <ActivityIndicator color={colors.red} />
          ) : (
            <Pressable onPress={() => setReloadKey((k) => k + 1)} style={styles.retry}>
              <Text style={styles.retryText}>{t("Programın yüklenemedi.")}</Text>
              <Text style={[styles.retryText, styles.retryLink]}>{t("Tekrar dene")}</Text>
            </Pressable>
          )}
        </SafeAreaView>
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.safeRed} edges={['top']}>
      <ScrollView style={styles.list} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/* the red band under the title and the quick-fill chips (design A) */}
        <ScrollBand height={bandH} />
        <Text style={styles.title}>{t("Programım")}</Text>
        <Text style={styles.subtitle}>{t("Öğrenciler sadece buradaki saatlerde ders alabilir. Program her hafta tekrarlanır.")}</Text>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.presets}
          contentContainerStyle={styles.presetsInner}
          onLayout={bandLayout}
        >
          <Pressable onPress={() => applyPreset(WEEKDAYS, '19:00', '21:00')} style={styles.preset}>
            <Text style={styles.presetText}>{t("+ Akşamlar 19–22")}</Text>
          </Pressable>
          <Pressable onPress={() => applyPreset(WEEKDAYS, '09:00', '11:00')} style={styles.preset}>
            <Text style={styles.presetText}>{t("+ Hafta içi 9–12")}</Text>
          </Pressable>
          <Pressable onPress={() => applyPreset([6, 0], '10:00', '17:00')} style={styles.preset}>
            <Text style={styles.presetText}>{t("+ Hafta sonu 10–18")}</Text>
          </Pressable>
          <Pressable onPress={clearAll} style={[styles.preset, styles.presetClear]}>
            <Text style={[styles.presetText, { color: colors.red }]}>{t("Temizle")}</Text>
          </Pressable>
        </ScrollView>

        <View style={styles.table}>
          {DAY_COLUMNS.map(([label, dayIdx], i) => {
            const slots = weekSlots[dayIdx] || [];
            const open = openDay === dayIdx;
            return (
              <View key={dayIdx} style={[styles.row, i === DAY_COLUMNS.length - 1 && !open && { borderBottomWidth: 0 }]}>
                <Pressable onPress={() => setOpenDay(open ? null : dayIdx)} style={styles.rowHead}>
                  <Text style={styles.dayName}>{t(label)}</Text>
                  <Text style={[styles.dayValue, slots.length === 0 && styles.dayValueOff]} numberOfLines={2}>
                    {slots.length === 0 ? t("Kapalı") : summarize(slots)}
                  </Text>
                  <Ionicons name={open ? 'chevron-up' : 'chevron-forward'} size={18} color={colors.faint} />
                </Pressable>
                {open && (
                  <View style={styles.editor}>
                    <Text style={styles.editorHint}>{t("Ders başlangıç saatlerine dokun. Her ders 50 dakika sürer.")}</Text>
                    <View style={styles.grid}>
                      {ALL_SLOTS.map((time) => {
                        const on = slots.includes(time);
                        return (
                          <Pressable key={time} onPress={() => toggleSlot(dayIdx, time)} style={[styles.cell, on && styles.cellOn]}>
                            <Text style={[styles.cellText, on && styles.cellTextOn]}>{time}</Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    {slots.length > 0 && (
                      <Pressable onPress={() => edit((prev) => ({ ...prev, [dayIdx]: [] }))} style={styles.dayClear}>
                        <Text style={styles.dayClearText}>{t("{0} gününü kapat", t(label))}</Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </View>
            );
          })}
        </View>

        {!!status && !dirty && (
          <View style={styles.statusRow}>
            <Ionicons name={status === 'saved' ? 'checkmark-circle' : 'alert-circle'} size={16} color={status === 'saved' ? colors.success : colors.error} />
            <Text style={styles.status}>{statusText}</Text>
          </View>
        )}

        <View style={styles.noticeCard}>
          <Text style={styles.noticeTitle}>{t("Rezervasyon için en az ne kadar önce?")}</Text>
          <Text style={styles.noticeHint}>
            {t("Öğrenciler bir dersi en az bu kadar süre önceden alabilir; daha yakın saatler onlara gösterilmez.")}
          </Text>
          <View style={styles.noticeRow} accessibilityRole="radiogroup">
            {([12, 24] as const).map((hours) => {
              const on = shownNotice === hours;
              return (
                <Pressable
                  key={hours}
                  onPress={() => pickNotice(hours)}
                  style={({ pressed }) => [styles.noticeOpt, on && styles.noticeOptOn, pressed && { opacity: 0.85 }]}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                >
                  <Text style={[styles.noticeOptText, on && styles.noticeOptTextOn]}>{t("{0} saat", hours)}</Text>
                </Pressable>
              );
            })}
          </View>
          {noticeFailed && <Text style={[styles.status, { color: colors.error, marginTop: 8 }]}>{t("Kaydedilemedi. Tekrar dene.")}</Text>}
        </View>
      </ScrollView>

      {dirty && (
        <View style={styles.bar}>
          {!!status && <Text style={[styles.status, { color: colors.error, marginBottom: 6 }]}>{statusText}</Text>}
          <Pressable onPress={handleSave} disabled={saving} style={({ pressed }) => [styles.save, { opacity: saving ? 0.7 : pressed ? 0.88 : 1 }]}>
            {saving ? <ActivityIndicator color={colors.onRed} /> : <Text style={styles.saveText}>{t("Değişiklikleri kaydet")}</Text>}
          </Pressable>
        </View>
      )}
    </SafeAreaView>
  );
}

// "19:00","20:00","21:00" → "19:00–21:50": starts up to an hour apart read as one
// stretch, from the first start to the last lesson's end
function summarize(slots: string[]) {
  const mins = slots.map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))).sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const m of mins) {
    const last = runs[runs.length - 1];
    if (last && m - last[1] <= 60) last[1] = m;
    else runs.push([m, m]);
  }
  const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return runs.map(([a, b]) => `${hhmm(a)}–${hhmm(b + 50)}`).join(' · ');
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  safe: { flex: 1, backgroundColor: 'transparent' },
  // the status bar area is plain red; the list paints the ground and carries the band
  safeRed: { flex: 1, backgroundColor: colors.header },
  list: { flex: 1, backgroundColor: colors.bg },
  centered: { alignItems: 'center', justifyContent: 'center' },
  retry: { alignItems: 'center', gap: 6, padding: 20 },
  retryText: { fontFamily: fonts.bodySemibold, fontSize: 14, color: colors.ink, textAlign: 'center' },
  retryLink: { fontFamily: fonts.bodyExtraBold, color: colors.red },
  content: { paddingHorizontal: 16, paddingTop: 6, paddingBottom: 24 },
  title: { fontFamily: fonts.display, fontSize: 26, color: colors.ink, letterSpacing: -0.8 },
  subtitle: { fontFamily: fonts.bodyMedium, fontSize: 13, lineHeight: 19, color: colors.muted, marginTop: 4 },
  presets: { marginHorizontal: -16, marginTop: 14, marginBottom: 12 },
  presetsInner: { paddingHorizontal: 16, gap: 8 },
  // quick-fill chips on the white header
  preset: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  presetClear: { backgroundColor: colors.redSoft, borderColor: colors.redSoft },
  presetText: { fontFamily: fonts.bodyBold, fontSize: 13, color: colors.ink },
  table: { backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.border, borderRadius: 8, overflow: 'hidden' },
  row: { borderBottomWidth: 1, borderBottomColor: colors.borderSoft },
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 13 },
  dayName: { width: 40, fontFamily: fonts.bodyBold, fontSize: 14.5, color: colors.ink },
  dayValue: { flex: 1, fontFamily: fonts.bodySemibold, fontSize: 14, color: '#444' },
  dayValueOff: { color: '#b5b5b5' },
  editor: { paddingHorizontal: 14, paddingBottom: 14 },
  editorHint: { fontFamily: fonts.bodyMedium, fontSize: 12, color: colors.faint, marginBottom: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  cell: { width: '23.5%', alignItems: 'center', paddingVertical: 9, borderRadius: 6, backgroundColor: colors.panel2 },
  cellOn: { backgroundColor: colors.dark },
  cellText: { fontFamily: fonts.bodyBold, fontSize: 13, color: colors.muted, fontVariant: ['tabular-nums'] },
  cellTextOn: { color: colors.onRed },
  dayClear: { alignSelf: 'flex-start', marginTop: 12 },
  dayClearText: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.error },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12 },
  status: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.muted },
  bar: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 6, backgroundColor: colors.bg },
  save: { height: 54, borderRadius: 8, backgroundColor: colors.dark, alignItems: 'center', justifyContent: 'center' },
  noticeCard: { marginTop: 24, padding: 16, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.panel },
  noticeTitle: { fontFamily: fonts.bodyBold, fontSize: 15, color: colors.ink },
  noticeHint: { fontFamily: fonts.body, fontSize: 13, lineHeight: 18, color: colors.muted, marginTop: 4 },
  noticeRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  noticeOpt: { flex: 1, height: 44, borderRadius: 8, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  noticeOptOn: { backgroundColor: colors.red, borderColor: colors.red },
  noticeOptText: { fontFamily: fonts.bodyBold, fontSize: 14, color: colors.ink },
  noticeOptTextOn: { color: colors.onRed },
  saveText: { fontFamily: fonts.bodyExtraBold, fontSize: 15, color: colors.onRed },
});
