import { Ionicons } from '@expo/vector-icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { DAY_NAMES, localDateKey, trialPrice } from '../lib/bookings';
import { getLang, useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * The booking screen's day / time picker (design "kartı takvim"): the
 * trial's length as two tiles, a two-week calendar on a champagne card,
 * the day's times under part-of-day tabs with a sliding red line, and the
 * times as three-across buttons that spring in. Transforms and opacity
 * only (native driver); with "reduce motion" on, everything is simply there.
 */

const NATIVE = Platform.OS !== 'web';
export const INK = '#141416';
export const HAIR = '#e8e8ea';
const OFF = '#bdb6af';
const EASE = Easing.bezier(0.2, 0.8, 0.2, 1);

let reduceMotion = false;
AccessibilityInfo.isReduceMotionEnabled()
  .then((on) => {
    reduceMotion = on;
  })
  .catch(() => {});
AccessibilityInfo.addEventListener?.('reduceMotionChanged', (on) => {
  reduceMotion = on;
});

/** whether "reduce motion" is on (for the screen's own bits of motion) */
export function motionReduced() {
  return reduceMotion;
}

export const NATIVE_DRIVER = NATIVE;
export const EASE_OUT = EASE;

/** springs a 0..1 value to `on`, or just sets it with reduce motion on */
function useToggle(on: boolean, config: { friction?: number; tension?: number } = {}) {
  const value = useRef(new Animated.Value(on ? 1 : 0)).current;
  useEffect(() => {
    if (reduceMotion) {
      value.setValue(on ? 1 : 0);
      return;
    }
    Animated.spring(value, { toValue: on ? 1 : 0, friction: 6, tension: 150, ...config, useNativeDriver: NATIVE }).start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, value]);
  return value;
}

// ---------- the trial's length ----------

export function DurationTiles({
  minutes,
  lessonPrice,
  onChange,
}: {
  minutes: 25 | 50;
  /** the teacher's 50-minute price */
  lessonPrice: number;
  onChange: (minutes: 25 | 50) => void;
}) {
  const t = useT();
  const options: { m: 25 | 50; sub: string }[] = [
    { m: 25, sub: t("Tanışma ve plan") },
    { m: 50, sub: t("Tanışma + ilk ders") },
  ];
  return (
    <View style={styles.tiles} accessibilityRole="radiogroup">
      {options.map((o) => (
        <DurationTile
          key={o.m}
          on={minutes === o.m}
          title={t("{0} dk", o.m)}
          price={`₺${trialPrice(lessonPrice, o.m)}`}
          sub={o.sub}
          onPress={() => onChange(o.m)}
        />
      ))}
    </View>
  );
}

function DurationTile({ on, title, price, sub, onPress }: { on: boolean; title: string; price: string; sub: string; onPress: () => void }) {
  const tick = useToggle(on, { friction: 5, tension: 170 });
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.tile, on && styles.tileOn, pressed && !on && styles.tilePressed]}
      accessibilityRole="radio"
      accessibilityState={{ selected: on }}
      accessibilityLabel={`${title}, ${price}, ${sub}`}
    >
      <Animated.View
        style={[
          styles.tileTick,
          {
            opacity: tick.interpolate({ inputRange: [0, 0.3], outputRange: [0, 1], extrapolate: 'clamp' }),
            transform: [{ scale: tick.interpolate({ inputRange: [0, 1], outputRange: [0.01, 1] }) }],
          },
        ]}
      >
        <Ionicons name="checkmark" size={14} color="#ffffff" />
      </Animated.View>
      <Text style={styles.tileTitle}>{title}</Text>
      <Text style={styles.tilePrice}>{price}</Text>
      <Text style={styles.tileSub}>{sub}</Text>
    </Pressable>
  );
}

// ---------- the calendar card ----------

const MONTHS_FULL = {
  tr: ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

function monthSpan(first: Date, last: Date) {
  const names = MONTHS_FULL[getLang()];
  const a = names[first.getMonth()];
  const b = names[last.getMonth()];
  if (first.getFullYear() !== last.getFullYear()) return `${a} ${first.getFullYear()} – ${b} ${last.getFullYear()}`;
  if (a === b) return `${a} ${first.getFullYear()}`;
  return `${a} – ${b} ${first.getFullYear()}`;
}

function addDays(date: Date, n: number) {
  const d = new Date(date);
  d.setDate(date.getDate() + n);
  return d;
}

/**
 * Two weeks at a time, Monday first, from the week the first bookable day
 * is in. Days outside the bookable ones, and days with no open time, are
 * greyed and can't be picked; the teacher's today has a ring.
 */
export function CalendarCard({
  days,
  openDays,
  selected,
  onPick,
}: {
  /** the bookable days, the teacher's today first */
  days: { date: Date; key: string }[];
  openDays: Record<string, boolean>;
  selected: string | null;
  onPick: (key: string) => void;
}) {
  const t = useT();
  const bookable = useMemo(() => new Set(days.map((d) => d.key)), [days]);
  const start = useMemo(() => {
    const first = days[0]?.date ?? new Date();
    // getDay(): Sunday 0 - back to that week's Monday
    return addDays(first, -((first.getDay() + 6) % 7));
  }, [days]);
  const pageCount = useMemo(() => {
    const last = days[days.length - 1]?.date;
    if (!last) return 1;
    const span = Math.round((new Date(last).setHours(12) - new Date(start).setHours(12)) / 86_400_000);
    return Math.max(1, Math.ceil((span + 1) / 14));
  }, [days, start]);
  const pageOf = (key: string | null) => {
    const i = key ? days.findIndex((d) => d.key === key) : -1;
    if (i < 0) return 0;
    const span = Math.round((new Date(days[i].date).setHours(12) - new Date(start).setHours(12)) / 86_400_000);
    return Math.min(pageCount - 1, Math.floor(span / 14));
  };
  const [page, setPage] = useState(() => pageOf(selected));
  const slide = useRef(new Animated.Value(0)).current;

  function go(to: number, dir: number) {
    if (to < 0 || to >= pageCount || to === page) return;
    setPage(to);
    if (reduceMotion) return;
    slide.setValue(dir);
    Animated.timing(slide, { toValue: 0, duration: 340, easing: EASE, useNativeDriver: NATIVE }).start();
  }

  // a day chosen elsewhere (the first open day, a ?date= from the profile) shows its page
  useEffect(() => {
    const p = pageOf(selected);
    if (p !== page) go(p, p > page ? 1 : -1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, pageCount]);

  const cells = Array.from({ length: 14 }, (_, i) => {
    const date = addDays(start, page * 14 + i);
    return { date, key: localDateKey(date) };
  });
  const todayKey = days[0]?.key;
  // Monday first
  const weekdays = [1, 2, 3, 4, 5, 6, 0].map((d) => DAY_NAMES[d]);

  return (
    <View style={styles.cal}>
      <View style={styles.calHead}>
        <Text style={styles.calMonth}>{monthSpan(cells[0].date, cells[13].date)}</Text>
        {pageCount > 1 && (
          <View style={styles.calArrows}>
            <Pressable
              onPress={() => go(page - 1, -1)}
              disabled={page === 0}
              style={[styles.calArrow, page === 0 && styles.calArrowOff]}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t("Önceki iki hafta")}
            >
              <Ionicons name="chevron-back" size={15} color={colors.champagneText} />
            </Pressable>
            <Pressable
              onPress={() => go(page + 1, 1)}
              disabled={page >= pageCount - 1}
              style={[styles.calArrow, page >= pageCount - 1 && styles.calArrowOff]}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t("Sonraki iki hafta")}
            >
              <Ionicons name="chevron-forward" size={15} color={colors.champagneText} />
            </Pressable>
          </View>
        )}
      </View>
      <View style={styles.calRow}>
        {weekdays.map((name, i) => (
          <Text key={i} style={styles.calWeekday}>
            {name}
          </Text>
        ))}
      </View>
      <Animated.View
        style={[
          styles.calGrid,
          {
            opacity: slide.interpolate({ inputRange: [-1, 0, 1], outputRange: [0.15, 1, 0.15] }),
            transform: [{ translateX: slide.interpolate({ inputRange: [-1, 0, 1], outputRange: [-32, 0, 32] }) }],
          },
        ]}
      >
        {cells.map(({ date, key }) => (
          <DayCell
            key={key}
            day={date.getDate()}
            open={bookable.has(key) && !!openDays[key]}
            today={key === todayKey}
            on={selected === key}
            onPress={() => onPick(key)}
            label={`${date.getDate()} ${MONTHS_FULL[getLang()][date.getMonth()]}, ${DAY_NAMES[date.getDay()]}`}
          />
        ))}
      </Animated.View>
    </View>
  );
}

function DayCell({ day, open, today, on, onPress, label }: { day: number; open: boolean; today: boolean; on: boolean; onPress: () => void; label: string }) {
  const v = useToggle(on, { friction: 5, tension: 180 });
  return (
    <View style={styles.cellWrap}>
      <Pressable
        onPress={onPress}
        disabled={!open}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled: !open, selected: on }}
      >
        <Animated.View
          style={[
            styles.cell,
            today && !on && styles.cellToday,
            { transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [1, 1.06] }) }] },
          ]}
        >
          <Animated.View
            style={[styles.cellFill, { opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolate: 'clamp' }) }]}
          />
          <Text style={[styles.cellText, !open && styles.cellTextOff, on && styles.cellTextOn]}>{day}</Text>
        </Animated.View>
      </Pressable>
    </View>
  );
}

// ---------- the part-of-day tabs ----------

export function PartTabs({
  parts,
  active,
  onPick,
}: {
  parts: { key: string; label: string }[];
  active: string;
  onPick: (key: string) => void;
}) {
  const [layouts, setLayouts] = useState<Record<string, { x: number; width: number }>>({});
  const x = useRef(new Animated.Value(0)).current;
  const scale = useRef(new Animated.Value(0)).current;
  const placed = useRef(false);

  useEffect(() => {
    const l = layouts[active];
    if (!l) return;
    // a 100-wide line, moved and stretched (both on the native driver)
    const toX = l.x + l.width / 2 - 50;
    const toScale = l.width / 100;
    if (!placed.current || reduceMotion) {
      placed.current = true;
      x.setValue(toX);
      scale.setValue(toScale);
      return;
    }
    Animated.parallel([
      Animated.timing(x, { toValue: toX, duration: 360, easing: EASE, useNativeDriver: NATIVE }),
      Animated.timing(scale, { toValue: toScale, duration: 360, easing: EASE, useNativeDriver: NATIVE }),
    ]).start();
  }, [active, layouts, x, scale]);

  return (
    <View style={styles.tabsWrap}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
        {parts.map((p) => {
          const on = p.key === active;
          return (
            <Pressable
              key={p.key}
              onPress={() => onPick(p.key)}
              onLayout={(e) => {
                const { x: lx, width } = e.nativeEvent.layout;
                setLayouts((prev) => (prev[p.key]?.x === lx && prev[p.key]?.width === width ? prev : { ...prev, [p.key]: { x: lx, width } }));
              }}
              style={styles.tab}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
            >
              <Text style={[styles.tabText, on && styles.tabTextOn]}>{p.label}</Text>
            </Pressable>
          );
        })}
        <Animated.View
          pointerEvents="none"
          style={[styles.tabLine, { opacity: layouts[active] ? 1 : 0, transform: [{ translateX: x }, { scaleX: scale }] }]}
        />
      </ScrollView>
    </View>
  );
}

// ---------- the times ----------

/** Three across; they spring in one after another (remount to replay). */
export function TimeChips({
  items,
  selected,
  width,
  onPick,
}: {
  items: { time: string; start: string; end: string }[];
  selected: string | null;
  /** one chip's width */
  width: number;
  onPick: (time: string) => void;
}) {
  return (
    <View style={styles.chips}>
      {items.map((it, i) => (
        <TimeChip key={it.time} index={i} label={it.start} end={it.end} on={selected === it.time} width={width} onPress={() => onPick(it.time)} />
      ))}
    </View>
  );
}

function TimeChip({ index, label, end, on, width, onPress }: { index: number; label: string; end: string; on: boolean; width: number; onPress: () => void }) {
  const t = useT();
  const v = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;
  useEffect(() => {
    if (reduceMotion) return;
    Animated.spring(v, { toValue: 1, delay: index * 40, friction: 6, tension: 120, useNativeDriver: NATIVE }).start();
  }, [v, index]);
  return (
    <Animated.View
      style={{
        width,
        opacity: v.interpolate({ inputRange: [0, 0.5], outputRange: [0, 1], extrapolate: 'clamp' }),
        transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) }],
      }}
    >
      <Pressable
        onPress={onPress}
        style={({ pressed }) => [styles.chip, on && styles.chipOn, pressed && !on && styles.chipPressed]}
        accessibilityRole="button"
        accessibilityState={{ selected: on }}
        accessibilityLabel={end ? `${label}, ${t("{0} bitiş", end)}` : label}
      >
        <Text style={[styles.chipText, on && styles.chipTextOn]}>{label}</Text>
      </Pressable>
    </Animated.View>
  );
}

// ---------- the time zone line ----------

/** "Istanbul (GMT+3)" for the phone's own time zone - the times are shown in it */
export function viewerZoneLabel() {
  const minutes = -new Date().getTimezoneOffset();
  const h = Math.floor(Math.abs(minutes) / 60);
  const m = Math.abs(minutes) % 60;
  const gmt = `GMT${minutes >= 0 ? '+' : '-'}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
  let city = '';
  try {
    city = (Intl.DateTimeFormat().resolvedOptions().timeZone || '').split('/').pop()?.replace(/_/g, ' ') ?? '';
  } catch {
    city = '';
  }
  return city && city !== 'UTC' ? `${city} (${gmt})` : gmt;
}

const styles = StyleSheet.create({
  tiles: { flexDirection: 'row', gap: 10 },
  tile: {
    flex: 1,
    borderRadius: 14,
    backgroundColor: colors.champagne,
    padding: 14,
    borderWidth: 2,
    borderColor: 'transparent',
  },
  tileOn: { backgroundColor: '#ffffff', borderColor: colors.red },
  tilePressed: { backgroundColor: '#ece8e4' },
  tileTick: {
    position: 'absolute',
    right: 10,
    top: 10,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.red,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileTitle: { fontFamily: fonts.tight, fontSize: 24, letterSpacing: -0.7, color: INK },
  tilePrice: { fontFamily: fonts.bodyBold, fontSize: 14, color: colors.red, marginTop: 1 },
  tileSub: { fontFamily: fonts.body, fontSize: 12.5, color: colors.champagneText, marginTop: 2 },

  cal: { marginTop: 14, padding: 14, borderRadius: 16, backgroundColor: colors.champagne },
  calHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 28 },
  calMonth: { fontFamily: fonts.tight, fontSize: 16, letterSpacing: -0.3, color: INK, flexShrink: 1 },
  calArrows: { flexDirection: 'row', gap: 6 },
  calArrow: { width: 28, height: 28, borderRadius: 14, backgroundColor: '#ffffff', alignItems: 'center', justifyContent: 'center' },
  calArrowOff: { opacity: 0.4 },
  calRow: { flexDirection: 'row', marginTop: 10 },
  calWeekday: {
    width: `${100 / 7}%`,
    textAlign: 'center',
    fontFamily: fonts.bodySemibold,
    fontSize: 11.5,
    color: colors.champagneText,
  },
  calGrid: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 6, rowGap: 4 },
  cellWrap: { width: `${100 / 7}%`, paddingHorizontal: 2 },
  cell: { height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  cellToday: { borderWidth: 1.5, borderColor: colors.champagneText },
  cellFill: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.red },
  cellText: { fontFamily: fonts.tightBold, fontSize: 15, color: INK },
  cellTextOff: { color: OFF },
  cellTextOn: { color: '#ffffff' },

  tabsWrap: { marginTop: 18, borderBottomWidth: 1, borderBottomColor: HAIR },
  tabs: { flexDirection: 'row', gap: 18 },
  tab: { paddingBottom: 10 },
  tabText: { fontFamily: fonts.bodySemibold, fontSize: 14.5, color: colors.muted },
  tabTextOn: { color: INK },
  tabLine: { position: 'absolute', left: 0, bottom: 0, width: 100, height: 3, borderRadius: 2, backgroundColor: colors.red },

  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 14 },
  chip: {
    height: 46,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: HAIR,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipOn: { backgroundColor: colors.red, borderColor: colors.red },
  chipPressed: { backgroundColor: colors.champagne },
  chipText: { fontFamily: fonts.tightBold, fontSize: 16, color: INK },
  chipTextOn: { color: '#ffffff' },
});
