import Ionicons from '@expo/vector-icons/Ionicons';
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import {
  Animated,
  Easing,
  Keyboard,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type ScrollViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { select } from '../lib/haptics';
import { countryKey, teacherCountry } from '../lib/countries';
import { tr, useLang, useT, type Lang } from '../lib/i18n';
import { speaksEnglishNatively } from '../lib/languages';
import type { Teacher } from '../lib/teachers-data';
import { colors, fonts, radius } from '../lib/theme';
import { motionReduced, viewerZoneLabel } from './SlotPicker';

/**
 * Keşfet's search and filters: a search bar that is always there, and a
 * row of chips. Every chip opens the same full filter page (like Preply's
 * "Filter tutors"), already scrolled to its own section - Fiyat opens with
 * the price on top - and "Filtreler" opens it at the start. The page works
 * on a copy: "N öğretmeni göster" applies it, the cross drops it.
 *
 * The filters and the way they match are the website's (teachers.html):
 * price range, lesson times (time blocks + days, read from the teacher's
 * own availability grid), lesson topic, level, the languages the teacher
 * speaks and the sort order - plus the country of birth and "Ana dili
 * İngilizce", both from what the teacher wrote on the application form.
 */

export type Sort = 'default' | 'priceLow' | 'priceHigh' | 'rating';

export type Filters = {
  query: string;
  priceMin: number;
  priceMax: number; // PRICE_TOP means "and above"
  blocks: string[]; // "18:00-21:00"
  days: number[]; // 0 = Sunday
  levels: string[];
  tags: string[];
  langs: string[];
  countries: string[]; // countryKey
  native: boolean; // English as their mother tongue
  sort: Sort;
  favoritesOnly: boolean;
};

export const PRICE_TOP = 1000;
const PRICE_STEP = 50;

export const EMPTY_FILTERS: Filters = {
  query: '',
  priceMin: 0,
  priceMax: PRICE_TOP,
  blocks: [],
  days: [],
  levels: [],
  tags: [],
  langs: [],
  countries: [],
  native: false,
  sort: 'default',
  favoritesOnly: false,
};

const TIME_GROUPS: { label: string; blocks: [string, string, ComponentProps<typeof Ionicons>['name']][] }[] = [
  {
    label: 'Gündüz',
    blocks: [
      ['09:00', '12:00', 'sunny-outline'],
      ['12:00', '15:00', 'sunny'],
      ['15:00', '18:00', 'partly-sunny-outline'],
    ],
  },
  {
    label: 'Akşam ve gece',
    blocks: [
      ['18:00', '21:00', 'cloudy-night-outline'],
      ['21:00', '24:00', 'moon-outline'],
      ['00:00', '03:00', 'moon'],
    ],
  },
  {
    label: 'Sabah',
    blocks: [
      ['03:00', '06:00', 'star-outline'],
      ['06:00', '09:00', 'sunny-outline'],
    ],
  },
];
// Monday first, like the website
const DAYS: [number, string][] = [
  [1, 'Pzt'],
  [2, 'Sal'],
  [3, 'Çar'],
  [4, 'Per'],
  [5, 'Cum'],
  [6, 'Cmt'],
  [0, 'Paz'],
];
const LEVELS: [string, string][] = [
  ['Başlangıç', 'A1–A2'],
  ['Orta', 'B1–B2'],
  ['İleri', 'C1–C2'],
];
const TAGS = ['Konuşma', 'IELTS', 'TOEFL', 'YDS', 'YÖKDİL', 'YDT', 'İş İngilizcesi'];
// a language and the ways a teacher's profile may write it, already folded
// (see fold) - the website's LANGUAGE_NAMES (teachers.html). English isn't
// offered: every teacher here teaches it.
const LANGS: [string, string[]][] = [
  ['Türkçe', ['turkish', 'turkce']],
  ['Almanca', ['german', 'almanca', 'deutsch']],
  ['Fransızca', ['french', 'fransizca', 'francais']],
  ['İspanyolca', ['spanish', 'ispanyolca', 'espanol']],
];
const SORTS: [Sort, string][] = [
  ['default', 'Önerilen'],
  ['priceLow', 'En düşük fiyat'],
  ['priceHigh', 'En yüksek fiyat'],
  ['rating', 'En yüksek puan'],
];

const blockKey = (start: string, end: string) => `${start}-${end}`;
const blockLabel = (key: string) => key.split('-').map((x) => String(Number(x.slice(0, 2)))).join('–');

// How far ahead of UTC a zone is right now, in minutes - kept for a few
// minutes per zone, since the filter asks for every teacher on every tap
const zoneOffsets = new Map<string, { at: number; minutes: number }>();
function zoneOffsetMinutes(timeZone: string): number {
  const now = Date.now();
  const hit = zoneOffsets.get(timeZone);
  if (hit && now - hit.at < 5 * 60000) return hit.minutes;
  const at = new Date(Math.floor(now / 60000) * 60000);
  let minutes: number;
  try {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
        .formatToParts(at)
        .map((x) => [x.type, x.value])
    );
    const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), p.hour === '24' ? 0 : Number(p.hour), Number(p.minute));
    minutes = Math.round((asUtc - at.getTime()) / 60000);
  } catch {
    // an unknown zone name: read the grid as the viewer's own time
    minutes = -at.getTimezoneOffset();
  }
  zoneOffsets.set(timeZone, { at: now, minutes });
  return minutes;
}

const DAY_MIN = 24 * 60;
const toMinutes = (hhmm: string) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
};

// The teacher's weekly grid (teachers.html teacherMatchesDayBlock's
// precedence: a saved availability_dates grid, else weekly_availability),
// as [day, minute] pairs in the VIEWER's own week. The grid is wall-clock
// time in the teacher's zone, while the booking screen shows every time in
// the student's own ("Saatler senin saat dilimine göre") - read as-is, a
// student abroad (or a teacher abroad) filtering for evenings got teachers
// free hours away from them. Null when there's no grid to check (demo
// teachers, a new teacher) - they're not hidden over it.
function viewerWeekSlots(t: Teacher): [number, number][] | null {
  const dates = t.availabilityDates as any;
  let slotsOf: (day: number) => unknown;
  if (dates && dates._set === true) slotsOf = (day) => dates[String(day)];
  else if (t.weeklyAvailability) slotsOf = (day) => t.weeklyAvailability![day];
  else return null;
  const shift = -new Date().getTimezoneOffset() - zoneOffsetMinutes(t.timezone || 'Europe/Istanbul');
  const week = 7 * DAY_MIN;
  const out: [number, number][] = [];
  for (let day = 0; day < 7; day++) {
    const slots = slotsOf(day);
    if (!Array.isArray(slots)) continue;
    for (const time of slots) {
      const m = toMinutes(time);
      if (!Number.isFinite(m)) continue;
      const at = (((day * DAY_MIN + m + shift) % week) + week) % week;
      out.push([Math.floor(at / DAY_MIN), at % DAY_MIN]);
    }
  }
  return out;
}

// teachers.html teacherMatchesAvailability: any picked day with a slot in
// any picked block (nothing picked on one side = no limit on it)
function matchesAvailability(t: Teacher, f: Filters) {
  if (!f.blocks.length && !f.days.length) return true;
  const slots = viewerWeekSlots(t);
  if (!slots) return true;
  const blocks = f.blocks.length ? f.blocks.map((k) => k.split('-').map(toMinutes)) : [[0, DAY_MIN]];
  return slots.some(([day, m]) => (!f.days.length || f.days.includes(day)) && blocks.some(([start, end]) => m >= start && m < end));
}

// Search and language text compared without caring about case, the
// Turkish dotted / dotless i or accents ("IELTS", "ielts" and "ıelts";
// "ayse" and "Ayşe"; "Français" and "francais") - the website's
// foldLanguageText (teachers.html). The letter map covers an engine
// without String.normalize.
const PLAIN: Record<string, string> = { ç: 'c', ğ: 'g', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };
function fold(x: string | null | undefined) {
  let s = String(x || '')
    .replace(/[İI]/g, 'i')
    .toLowerCase()
    .replace(/ı/g, 'i');
  try {
    s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');
  } catch {}
  return s.replace(/[çğöşüâîû]/g, (c) => PLAIN[c]);
}

export function matchesFilters(t: Teacher, f: Filters, favoriteIds: string[]) {
  const q = fold(f.query.trim());
  const price = Number(t.price);
  // the card shows the topic in the app's language ("Speaking" for
  // "Konuşma"), so the search finds it by that word too (built only for a
  // search: the filter page runs this for every teacher on every option)
  if (q && !fold([t.name, t.role, tr(t.role), ...t.tags, ...t.tags.map((x) => tr(x)), ...t.specialties].join(' ')).includes(q))
    return false;
  if (f.tags.length) {
    const tags = fold(t.tags.join(' '));
    if (!f.tags.some((tag) => tags.includes(fold(tag)))) return false;
  }
  // a teacher with no level of their own (every registered teacher - the
  // form doesn't ask) teaches every level: picking one used to hide them all
  if (f.levels.length && t.level && !f.levels.includes(t.level)) return false;
  if (f.langs.length) {
    const langs = fold(t.languages);
    if (!f.langs.some((l) => (LANGS.find(([k]) => k === l)?.[1] || [fold(l)]).some((w) => langs.includes(w)))) return false;
  }
  if (f.countries.length) {
    const key = countryKey(t.country);
    if (!key || !f.countries.includes(key)) return false;
  }
  if (f.native && !speaksEnglishNatively(t.languages)) return false;
  if (price < f.priceMin || (f.priceMax < PRICE_TOP && price > f.priceMax)) return false;
  if (f.favoritesOnly && !favoriteIds.includes(t.id)) return false;
  return matchesAvailability(t, f);
}

export function applyFilters(list: Teacher[], f: Filters, favoriteIds: string[]) {
  const out = list.filter((t) => matchesFilters(t, f, favoriteIds));
  if (f.sort === 'priceLow') out.sort((a, b) => a.price - b.price);
  else if (f.sort === 'priceHigh') out.sort((a, b) => b.price - a.price);
  else if (f.sort === 'rating') out.sort((a, b) => (b.rating || 0) - (a.rating || 0));
  return out;
}

type Section = 'price' | 'time' | 'tags' | 'country' | 'native' | 'langs' | 'level' | 'sort';
const SECTIONS: [Section, string][] = [
  ['price', 'Fiyat'],
  ['time', 'Ders saati'],
  ['tags', 'Konu'],
  ['country', 'Ülke'],
  ['native', 'Ana dil'],
  ['langs', 'Diller'],
  ['level', 'Seviye'],
  ['sort', 'Sırala'],
];

function sectionOn(f: Filters, s: Section) {
  switch (s) {
    case 'price':
      return f.priceMin > 0 || f.priceMax < PRICE_TOP;
    case 'time':
      return f.blocks.length + f.days.length > 0;
    case 'tags':
      return f.tags.length > 0;
    case 'country':
      return f.countries.length > 0;
    case 'native':
      return f.native;
    case 'langs':
      return f.langs.length > 0;
    case 'level':
      return f.levels.length > 0;
    case 'sort':
      return f.sort !== 'default';
  }
}

// the filters themselves - not the search, the heart or the sort order
const activeSections = (f: Filters) => SECTIONS.filter(([s]) => s !== 'sort' && sectionOn(f, s)).length;

export function hasActiveFilters(f: Filters) {
  return !!f.query.trim() || f.favoritesOnly || activeSections(f) > 0;
}

// what the page's "Temizle" resets: every filter, not the search or the sort
function clearAll(f: Filters): Filters {
  return { ...EMPTY_FILTERS, query: f.query, sort: f.sort, favoritesOnly: f.favoritesOnly };
}

const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
const money = (n: number, top = false) => `₺${n}${top && n >= PRICE_TOP ? '+' : ''}`;

/** The countries the loaded teachers come from, most teachers first. */
function countryOptions(teachers: Teacher[], lang: Lang) {
  const byKey = new Map<string, { key: string; name: string; flag: string | null; count: number }>();
  for (const t of teachers) {
    const key = countryKey(t.country);
    if (!key) continue;
    const hit = byKey.get(key);
    if (hit) hit.count++;
    else {
      const c = teacherCountry(t.country, lang)!;
      byKey.set(key, { key, name: c.name, flag: c.flag, count: 1 });
    }
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, lang));
}

/** The search bar and the row of filter chips, on the red band. */
export function FilterBar({
  filters,
  onChange,
  teachers,
  favoriteIds,
}: {
  filters: Filters;
  onChange: (f: Filters) => void;
  teachers: Teacher[];
  favoriteIds: string[];
}) {
  const t = useT();
  const { lang } = useLang();
  const [open, setOpen] = useState<Section | 'all' | null>(null);

  const one = (list: string[]) => t(list[0]) + (list.length > 1 ? ` +${list.length - 1}` : '');
  function label(s: Section, name: string): string {
    if (!sectionOn(filters, s)) return t(name);
    switch (s) {
      case 'price':
        return `${money(filters.priceMin)}–${money(filters.priceMax, true)}`;
      case 'time':
        return `${t('Ders saati')} · ${filters.blocks.length + filters.days.length}`;
      case 'country': {
        const first = teachers.find((x) => countryKey(x.country) === filters.countries[0]);
        const c = first ? teacherCountry(first.country, lang) : null;
        const head = c?.flag || c?.name || t('Ülke');
        return filters.countries.length > 1 ? `${head} +${filters.countries.length - 1}` : c?.flag ? `${c.flag} ${c.name}` : head;
      }
      case 'native':
        return t('Ana dili İngilizce');
      case 'sort':
        return t(SORTS.find(([k]) => k === filters.sort)![1]);
      case 'tags':
        return one(filters.tags);
      case 'langs':
        return one(filters.langs);
      case 'level':
        return one(filters.levels);
    }
  }
  const active = activeSections(filters);

  function show(s: Section | 'all') {
    // the search field's keyboard stayed up over the page and hid its
    // "göster" button
    Keyboard.dismiss();
    setOpen(s);
  }

  return (
    <>
      <View style={styles.search}>
        <Ionicons name="search" size={17} color={colors.muted} />
        <TextInput
          value={filters.query}
          onChangeText={(query) => onChange({ ...filters, query })}
          placeholder={t('İsim, uzmanlık veya konu ara...')}
          placeholderTextColor={colors.faint}
          style={styles.searchInput}
          returnKeyType="search"
          autoCorrect={false}
          accessibilityLabel={t('Öğretmen ara')}
        />
        {!!filters.query && (
          <Pressable onPress={() => onChange({ ...filters, query: '' })} hitSlop={10} accessibilityLabel={t('Aramayı temizle')}>
            <Ionicons name="close-circle" size={18} color={colors.faint} />
          </Pressable>
        )}
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow} keyboardShouldPersistTaps="handled">
        <Pressable
          onPress={() => show('all')}
          style={({ pressed }) => [styles.chip, active > 0 && styles.chipOn, pressed && { opacity: 0.85 }]}
          accessibilityRole="button"
          accessibilityLabel={active ? `${t('Filtreler')}, ${active}` : t('Filtreler')}
        >
          <Ionicons name="options-outline" size={15} color={active ? colors.onRed : colors.ink} />
          <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.chipText, active > 0 && styles.chipTextOn]}>{t('Filtreler')}</Text>
          {active > 0 && (
            <View style={styles.badge}>
              <Text maxFontSizeMultiplier={FONT_CAP} style={styles.badgeText}>{active}</Text>
            </View>
          )}
        </Pressable>
        {SECTIONS.map(([s, name]) => {
          const on = sectionOn(filters, s);
          return (
            <Pressable
              key={s}
              onPress={() => show(s)}
              style={({ pressed }) => [styles.chip, on && styles.chipOn, pressed && { opacity: 0.85 }]}
              accessibilityRole="button"
            >
              {s === 'sort' && <Ionicons name="swap-vertical" size={14} color={on ? colors.onRed : colors.ink} />}
              <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.chipText, on && styles.chipTextOn]} numberOfLines={1}>
                {label(s, name)}
              </Text>
              <Ionicons name="chevron-down" size={13} color={on ? colors.onRed : colors.ink} />
            </Pressable>
          );
        })}
      </ScrollView>
      {open && (
        <FilterPage
          start={open}
          filters={filters}
          teachers={teachers}
          favoriteIds={favoriteIds}
          onClose={() => setOpen(null)}
          onApply={(f) => {
            onChange(f);
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

const NATIVE = Platform.OS !== 'web';
// fixed-height chips, tiles and buttons: the phone's largest text setting
// (common on Samsung / Xiaomi) grows the words only this far, not out of them
const FONT_CAP = 1.3;

/**
 * Every filter on one page. It slides up already scrolled to `start`, whose
 * heading glows for a moment; the row of section names under the title
 * follows the scroll and jumps to a section when tapped.
 */
function FilterPage({
  start,
  filters,
  teachers,
  favoriteIds,
  onClose,
  onApply,
}: {
  start: Section | 'all';
  filters: Filters;
  teachers: Teacher[];
  favoriteIds: string[];
  onClose: () => void;
  onApply: (f: Filters) => void;
}) {
  const t = useT();
  const { lang } = useLang();
  const insets = useSafeAreaInsets();
  const { height: H } = useWindowDimensions();
  const [draft, setDraft] = useState<Filters>(filters);
  const count = useMemo(() => applyFilters(teachers, draft, favoriteIds).length, [teachers, draft, favoriteIds]);
  const inPrice = useMemo(
    () => teachers.filter((x) => Number(x.price) >= draft.priceMin && (draft.priceMax >= PRICE_TOP || Number(x.price) <= draft.priceMax)).length,
    [teachers, draft.priceMin, draft.priceMax]
  );
  const countries = useMemo(() => countryOptions(teachers, lang), [teachers, lang]);
  const anyOn = activeSections(draft) > 0;

  // the page waits off screen until it's scrolled to `start`, then slides up
  const slide = useRef(new Animated.Value(H)).current;
  const scrollRef = useRef<ScrollViewInstance>(null);
  const indexRef = useRef<ScrollViewInstance>(null);
  const sectionY = useRef<Partial<Record<Section, number>>>({});
  const chipX = useRef<Partial<Record<Section, number>>>({});
  const glow = useRef(Object.fromEntries(SECTIONS.map(([s]) => [s, new Animated.Value(0)])) as Record<Section, Animated.Value>).current;
  const contentH = useRef(0);
  const opened = useRef(false);
  const leaving = useRef(false);
  const [viewH, setViewH] = useState(0);
  const [lastH, setLastH] = useState(0);
  const [current, setCurrent] = useState<Section>(start === 'all' ? 'price' : start);
  // room under the last section, so any section can come up to the top
  const spacer = viewH && lastH ? Math.max(0, viewH - lastH) : 0;

  function flash(s: Section) {
    if (motionReduced()) return;
    glow[s].setValue(1);
    Animated.timing(glow[s], { toValue: 0, duration: 1100, delay: 350, easing: Easing.out(Easing.quad), useNativeDriver: NATIVE }).start();
  }

  function slideIn() {
    if (motionReduced()) {
      slide.setValue(0);
      return;
    }
    Animated.timing(slide, { toValue: 0, duration: 340, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }).start();
  }

  function tryOpen() {
    if (opened.current || !viewH || Object.keys(sectionY.current).length < SECTIONS.length) return;
    const y = start === 'all' ? 0 : sectionY.current[start] ?? 0;
    // the spacer has to be in before a late section can reach the top
    if (start !== 'all' && contentH.current < y + viewH - 1) return;
    opened.current = true;
    scrollRef.current?.scrollTo({ y, animated: false });
    followIndex(start === 'all' ? 'price' : start, false);
    // a frame for the scroll to land before the page shows
    requestAnimationFrame(() => {
      slideIn();
      if (start !== 'all') flash(start);
    });
  }

  // the viewport or the spacer arriving last
  useEffect(() => {
    tryOpen();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewH, lastH]);

  // never stuck off screen if a measurement doesn't come
  useEffect(() => {
    const timer = setTimeout(() => {
      if (opened.current) return;
      opened.current = true;
      if (start !== 'all' && sectionY.current[start] != null) scrollRef.current?.scrollTo({ y: sectionY.current[start]!, animated: false });
      slideIn();
    }, 600);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function leave(then: () => void) {
    if (leaving.current) return;
    leaving.current = true;
    if (motionReduced()) {
      then();
      return;
    }
    Animated.timing(slide, { toValue: H, duration: 260, easing: Easing.in(Easing.cubic), useNativeDriver: NATIVE }).start(() => then());
  }

  function followIndex(s: Section, animated = true) {
    setCurrent(s);
    const x = chipX.current[s];
    if (x != null) indexRef.current?.scrollTo({ x: Math.max(0, x - 16), animated });
  }

  function onScroll(y: number) {
    let cur: Section = 'price';
    for (const [s] of SECTIONS) {
      const top = sectionY.current[s];
      if (top != null && top <= y + 40) cur = s;
    }
    if (cur !== current) followIndex(cur);
  }

  function jump(s: Section) {
    const y = sectionY.current[s];
    if (y == null) return;
    scrollRef.current?.scrollTo({ y, animated: !motionReduced() });
    followIndex(s);
    flash(s);
  }

  const set = (patch: Partial<Filters>) => {
    select();
    setDraft((d) => ({ ...d, ...patch }));
  };
  // a chip or cell switched on or off: a selection tap, then the change
  const pickDraft: typeof setDraft = (next) => {
    select();
    setDraft(next);
  };

  function section(s: Section, title: string, hint: string | null, body: ReactNode) {
    return (
      <View
        key={s}
        style={[styles.sec, s === 'sort' && styles.secLast]}
        onLayout={(e) => {
          sectionY.current[s] = e.nativeEvent.layout.y;
          if (s === 'sort') setLastH(e.nativeEvent.layout.height);
          tryOpen();
        }}
      >
        <View style={styles.secHead}>
          <Animated.View pointerEvents="none" style={[styles.glow, { opacity: glow[s] }]} />
          <Text style={styles.secTitle} accessibilityRole="header">
            {title}
          </Text>
          {!!hint && <Text style={styles.secHint}>{hint}</Text>}
        </View>
        {body}
      </View>
    );
  }

  const zone = viewerZoneLabel();

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => leave(onClose)}>
      <Animated.View style={[styles.page, { paddingTop: insets.top, transform: [{ translateY: slide }] }]}>
        <View style={styles.top}>
          <View style={styles.bar}>
            <Pressable onPress={() => leave(onClose)} style={styles.x} hitSlop={6} accessibilityRole="button" accessibilityLabel={t('Kapat')}>
              <Ionicons name="close" size={21} color={colors.ink} />
            </Pressable>
            <Text style={styles.title} accessibilityRole="header">
              {t('Filtreler')}
            </Text>
            <Pressable onPress={() => setDraft(clearAll)} disabled={!anyOn} hitSlop={8} style={styles.clearBtn} accessibilityRole="button">
              <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.clear, !anyOn && styles.clearOff]}>{t('Temizle')}</Text>
            </Pressable>
          </View>
          <ScrollView ref={indexRef} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.index}>
            {SECTIONS.map(([s, name]) => {
              const on = s === current;
              return (
                <Pressable
                  key={s}
                  onLayout={(e) => (chipX.current[s] = e.nativeEvent.layout.x)}
                  onPress={() => jump(s)}
                  style={[styles.indexChip, on && styles.indexChipOn]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                >
                  {sectionOn(draft, s) && <View style={[styles.dot, on && styles.dotOn]} />}
                  <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.indexText, on && styles.indexTextOn]}>{t(name)}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>

        <ScrollView
          ref={scrollRef}
          style={styles.body}
          contentContainerStyle={styles.bodyIn}
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={32}
          onScroll={(e) => onScroll(e.nativeEvent.contentOffset.y)}
          onLayout={(e) => setViewH(e.nativeEvent.layout.height)}
          onContentSizeChange={(_w, h) => {
            contentH.current = h;
            tryOpen();
          }}
        >
          {section(
            'price',
            t('Fiyat'),
            t('50 dakikalık bir ders için'),
            <>
              <Text style={styles.priceBig}>
                {money(draft.priceMin)} – {money(draft.priceMax, true)}
              </Text>
              <RangeSlider
                min={0}
                max={PRICE_TOP}
                step={PRICE_STEP}
                low={draft.priceMin}
                high={draft.priceMax}
                onChange={(low, high) => set({ priceMin: low, priceMax: high })}
              />
              <View style={styles.ticks}>
                {[0, 250, 500, 750, PRICE_TOP].map((v) => (
                  <Text key={v} style={styles.tick}>
                    {money(v, true)}
                  </Text>
                ))}
              </View>
              <Text style={styles.live}>{t('Bu aralıkta {0} öğretmen', inPrice)}</Text>
            </>
          )}

          {section(
            'time',
            t('Ders saati'),
            t('Saatler senin saat dilimine göre · {0}', zone),
            <>
              {TIME_GROUPS.map((g) => (
                <View key={g.label} style={styles.group}>
                  <Text style={styles.mini}>{t(g.label).toLocaleUpperCase(lang === 'en' ? 'en-US' : 'tr-TR')}</Text>
                  <View style={styles.tiles}>
                    {g.blocks.map(([from, to, icon]) => {
                      const key = blockKey(from, to);
                      const on = draft.blocks.includes(key);
                      return (
                        <Pressable
                          key={key}
                          onPress={() => pickDraft((d) => ({ ...d, blocks: toggle(d.blocks, key) }))}
                          style={[styles.tile, on && styles.tileOn]}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: on }}
                        >
                          <Ionicons name={icon} size={18} color={on ? colors.red : colors.faint} />
                          <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.tileText, on && styles.tileTextOn]}>{blockLabel(key)}</Text>
                        </Pressable>
                      );
                    })}
                    {g.blocks.length < 3 && <View style={styles.tileGap} />}
                  </View>
                </View>
              ))}
              <View style={styles.group}>
                <Text style={styles.mini}>{t('GÜNLER')}</Text>
                <View style={styles.days}>
                  {DAYS.map(([d, name]) => {
                    const on = draft.days.includes(d);
                    return (
                      <Pressable
                        key={d}
                        onPress={() => pickDraft((x) => ({ ...x, days: toggle(x.days, d) }))}
                        style={[styles.day, on && styles.dayOn]}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: on }}
                      >
                        <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.dayText, on && styles.dayTextOn]}>{t(name)}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
              <Text style={styles.note}>{t('Öğretmenin kendi haftalık programına göre.')}</Text>
            </>
          )}

          {section(
            'tags',
            t('Konu'),
            t('Ne için çalışacaksın?'),
            <View style={styles.pills}>
              {TAGS.map((x) => (
                <Pill key={x} label={t(x)} on={draft.tags.includes(x)} onPress={() => pickDraft((d) => ({ ...d, tags: toggle(d.tags, x) }))} />
              ))}
            </View>
          )}

          {section(
            'country',
            t('Doğum ülkesi'),
            t('Öğretmenin profilinde yazdığı ülke'),
            countries.length ? (
              <>
                <View>
                  {countries.map((c, i) => {
                    const on = draft.countries.includes(c.key);
                    return (
                      <Pressable
                        key={c.key}
                        onPress={() => pickDraft((d) => ({ ...d, countries: toggle(d.countries, c.key) }))}
                        style={[styles.row, i > 0 && styles.rowLine]}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: on }}
                      >
                        <Text style={styles.flag}>{c.flag || ''}</Text>
                        <Text style={styles.rowText} numberOfLines={1}>
                          {c.name}
                        </Text>
                        <Text style={styles.rowCount}>{c.count}</Text>
                        <View style={[styles.box, on && styles.boxOn]}>{on && <Ionicons name="checkmark" size={15} color={colors.onRed} />}</View>
                      </Pressable>
                    );
                  })}
                </View>
                {draft.countries.length > 0 && <Text style={styles.hint}>{t('Ülkesini yazmamış öğretmenler bu seçimle listede görünmez.')}</Text>}
              </>
            ) : (
              <Text style={styles.hint}>{t('Henüz ülkesini yazan bir öğretmen yok.')}</Text>
            )
          )}

          {section(
            'native',
            t('Ana dil'),
            null,
            <Pressable
              onPress={() => set({ native: !draft.native })}
              style={styles.switchRow}
              accessibilityRole="switch"
              accessibilityState={{ checked: draft.native }}
            >
              <View style={styles.switchText}>
                <Text style={styles.switchTitle}>{t('Ana dili İngilizce olanlar')}</Text>
                <Text style={styles.switchSub}>{t('Profilinde İngilizce için «Ana dil» yazan öğretmenler')}</Text>
              </View>
              <View style={[styles.sw, draft.native && styles.swOn]}>
                <View style={[styles.knob, draft.native && styles.knobOn]} />
              </View>
            </Pressable>
          )}

          {section(
            'langs',
            t('Bu dili de konuşuyor'),
            t('İngilizce dışında öğretmenin bildiği dil'),
            <>
              <View style={styles.pills}>
                {LANGS.map(([x]) => (
                  <Pill key={x} label={t(x)} on={draft.langs.includes(x)} onPress={() => pickDraft((d) => ({ ...d, langs: toggle(d.langs, x) }))} />
                ))}
              </View>
              <Text style={styles.hint}>{t('Yeni başlıyorsan Türkçe bilen bir öğretmen ilk derslerde işini kolaylaştırır.')}</Text>
            </>
          )}

          {section(
            'level',
            t('Senin seviyen'),
            t('Bu seviyede ders veren öğretmenler'),
            <View style={styles.tiles}>
              {LEVELS.map(([x, sub]) => {
                const on = draft.levels.includes(x);
                return (
                  <Pressable
                    key={x}
                    onPress={() => pickDraft((d) => ({ ...d, levels: toggle(d.levels, x) }))}
                    style={[styles.tile, on && styles.tileOn]}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: on }}
                  >
                    <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.tileText, on && styles.tileTextOn]}>{t(x)}</Text>
                    <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.tileSub, on && styles.tileSubOn]}>{sub}</Text>
                  </Pressable>
                );
              })}
            </View>
          )}

          {section(
            'sort',
            t('Sırala'),
            null,
            <View>
              {SORTS.map(([value, name], i) => {
                const on = draft.sort === value;
                return (
                  <Pressable
                    key={value}
                    onPress={() => set({ sort: value })}
                    style={[styles.row, i > 0 && styles.rowLine]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                  >
                    <Text style={styles.rowText}>{t(name)}</Text>
                    <View style={[styles.radio, on && styles.radioOn]} />
                  </Pressable>
                );
              })}
            </View>
          )}

          <View style={{ height: spacer }} />
        </ScrollView>

        <View style={[styles.foot, { paddingBottom: Math.max(insets.bottom, 12) + 10 }]}>
          <Pressable
            onPress={() => leave(() => onApply(draft))}
            disabled={!count}
            style={({ pressed }) => [styles.show, !count && styles.showOff, pressed && { opacity: 0.9 }]}
            accessibilityRole="button"
          >
            <Text maxFontSizeMultiplier={FONT_CAP} style={styles.showText}>{count ? t('{0} öğretmeni göster', count) : t('Eşleşen öğretmen yok')}</Text>
          </Pressable>
        </View>
      </Animated.View>
    </Modal>
  );
}

function Pill({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={[styles.pill, on && styles.pillOn]} accessibilityRole="checkbox" accessibilityState={{ checked: on }}>
      <Text maxFontSizeMultiplier={FONT_CAP} style={[styles.pillText, on && styles.pillTextOn]}>{label}</Text>
    </Pressable>
  );
}

/** A two-handle slider (the price range), drawn without a library. */
function RangeSlider({
  min,
  max,
  step,
  low,
  high,
  onChange,
}: {
  min: number;
  max: number;
  step: number;
  low: number;
  high: number;
  onChange: (low: number, high: number) => void;
}) {
  const t = useT();
  const [width, setWidth] = useState(0);
  const state = useRef({ low, high, width, startX: 0, which: 'low' as 'low' | 'high' });
  state.current.low = low;
  state.current.high = high;
  state.current.width = width;

  const toX = (v: number) => (width ? ((v - min) / (max - min)) * width : 0);
  const fromX = (x: number) => {
    const w = state.current.width || 1;
    const raw = min + (Math.max(0, Math.min(w, x)) / w) * (max - min);
    return Math.round(raw / step) * step;
  };

  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (e) => {
          const x = e.nativeEvent.locationX;
          const s = state.current;
          const w = s.width || 1;
          const lowX = ((s.low - min) / (max - min)) * w;
          const highX = ((s.high - min) / (max - min)) * w;
          // the handle nearer the finger moves
          s.which = Math.abs(x - lowX) <= Math.abs(x - highX) ? 'low' : 'high';
          if (s.low === s.high) s.which = x > lowX ? 'high' : 'low';
          s.startX = x;
          move(x);
        },
        onPanResponderMove: (_e, g) => move(state.current.startX + g.dx),
        // the page scrolling up and down mustn't take the finger mid-drag
        onPanResponderTerminationRequest: () => false,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [min, max, step]
  );

  function move(x: number) {
    const s = state.current;
    const v = fromX(x);
    if (s.which === 'low') onChange(Math.min(v, s.high - step), s.high);
    else onChange(s.low, Math.max(v, s.low + step));
  }

  // the screen reader moves the range in steps: up raises the top, down
  // lowers the bottom
  function adjust(dir: 1 | -1) {
    if (dir > 0) onChange(low, Math.min(max, high + step));
    else onChange(Math.max(min, low - step), high);
  }

  return (
    <View
      style={styles.slider}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      {...responder.panHandlers}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={t('Ders ücreti')}
      accessibilityValue={{ text: `${money(low)} – ${money(high, true)}` }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(e) => adjust(e.nativeEvent.actionName === 'increment' ? 1 : -1)}
    >
      <View style={styles.track} pointerEvents="none" />
      <View style={[styles.trackOn, { left: toX(low), width: Math.max(0, toX(high) - toX(low)) }]} pointerEvents="none" />
      <View style={[styles.thumb, { left: toX(low) - 14 }]} pointerEvents="none" />
      <View style={[styles.thumb, { left: toX(high) - 14 }]} pointerEvents="none" />
    </View>
  );
}

const INK = '#141416';
const LINE = '#f0f0f2';

const styles = StyleSheet.create({
  search: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 48, borderRadius: 8, backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 14 },
  searchInput: { flex: 1, fontFamily: fonts.bodyMedium, fontSize: 14.5, color: colors.ink, paddingVertical: 0 },
  chipRow: { gap: 8, paddingVertical: 12, paddingRight: 16 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: radius.pill,
    paddingHorizontal: 13,
    paddingVertical: 8,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipOn: { backgroundColor: colors.red, borderColor: colors.red },
  chipText: { fontFamily: fonts.bodyBold, fontSize: 13, color: colors.ink, maxWidth: 190 },
  chipTextOn: { color: colors.onRed },
  badge: { minWidth: 18, height: 18, borderRadius: 4, paddingHorizontal: 5, backgroundColor: colors.onRed, alignItems: 'center', justifyContent: 'center' },
  badgeText: { fontFamily: fonts.bodyExtraBold, fontSize: 11, color: colors.red },

  page: { flex: 1, backgroundColor: colors.panel },
  top: { borderBottomWidth: 1, borderBottomColor: LINE },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 6, paddingBottom: 10 },
  x: { width: 40, height: 40, borderRadius: 10, backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, textAlign: 'center', fontFamily: fonts.tight, fontSize: 18, color: INK },
  clearBtn: { minWidth: 76, alignItems: 'flex-end' },
  clear: { fontFamily: fonts.bodyBold, fontSize: 14.5, color: colors.red },
  clearOff: { color: '#c7c7cc' },
  index: { gap: 6, paddingHorizontal: 16, paddingBottom: 12 },
  indexChip: { flexDirection: 'row', alignItems: 'center', gap: 5, height: 32, paddingHorizontal: 12, borderRadius: 8, backgroundColor: colors.wash },
  indexChipOn: { backgroundColor: INK },
  indexText: { fontFamily: fonts.bodyBold, fontSize: 12.5, color: colors.champagneText },
  indexTextOn: { color: '#ffffff' },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.red },
  dotOn: { backgroundColor: '#ffffff' },
  body: { flex: 1 },
  bodyIn: { paddingHorizontal: 18 },
  sec: { paddingTop: 22, paddingBottom: 24, gap: 14, borderBottomWidth: 1, borderBottomColor: LINE },
  secLast: { borderBottomWidth: 0 },
  secHead: { gap: 3, marginHorizontal: -10, marginTop: -6, paddingHorizontal: 10, paddingVertical: 6 },
  glow: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: 6, backgroundColor: colors.redSoft },
  secTitle: { fontFamily: fonts.tight, fontSize: 19, color: INK, letterSpacing: -0.2 },
  secHint: { fontFamily: fonts.body, fontSize: 13, lineHeight: 18, color: colors.muted },
  priceBig: { fontFamily: fonts.tight, fontSize: 26, color: colors.navy, letterSpacing: -0.4, fontVariant: ['tabular-nums'] },
  slider: { height: 44, justifyContent: 'center', marginHorizontal: 14 },
  track: { height: 4, borderRadius: 2, backgroundColor: '#e4e4e8' },
  trackOn: { position: 'absolute', height: 4, borderRadius: 2, backgroundColor: colors.red },
  thumb: {
    position: 'absolute',
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#ffffff',
    borderWidth: 2,
    borderColor: colors.red,
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  ticks: { flexDirection: 'row', justifyContent: 'space-between', marginTop: -6, paddingHorizontal: 2 },
  tick: { fontFamily: fonts.bodySemibold, fontSize: 11.5, color: colors.faint, fontVariant: ['tabular-nums'] },
  live: { fontFamily: fonts.bodyBold, fontSize: 12.5, color: colors.petrol },
  group: { gap: 8 },
  mini: { fontFamily: fonts.bodyBold, fontSize: 11.5, letterSpacing: 0.5, color: colors.faint },
  tiles: { flexDirection: 'row', gap: 8 },
  tile: {
    flex: 1,
    height: 64,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  tileGap: { flex: 1 },
  tileOn: { borderColor: colors.red, backgroundColor: colors.redSoft },
  tileText: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: INK, fontVariant: ['tabular-nums'] },
  tileTextOn: { color: colors.red },
  tileSub: { fontFamily: fonts.bodySemibold, fontSize: 12, color: colors.faint },
  tileSubOn: { color: colors.redLight },
  days: { flexDirection: 'row', gap: 6 },
  day: { flex: 1, height: 40, borderRadius: 6, borderWidth: 1.5, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  dayOn: { backgroundColor: colors.red, borderColor: colors.red },
  dayText: { fontFamily: fonts.bodyBold, fontSize: 12.5, color: INK },
  dayTextOn: { color: colors.onRed },
  note: { fontFamily: fonts.body, fontSize: 12, color: colors.faint },
  pills: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pill: { height: 38, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1.5, borderColor: colors.border, justifyContent: 'center' },
  pillOn: { backgroundColor: colors.red, borderColor: colors.red },
  pillText: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: INK },
  pillTextOn: { color: colors.onRed },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 50, paddingVertical: 8 },
  rowLine: { borderTopWidth: 1, borderTopColor: '#f4f4f6' },
  flag: { width: 26, fontSize: 21, textAlign: 'center' },
  rowText: { flex: 1, fontFamily: fonts.bodySemibold, fontSize: 15, color: INK },
  rowCount: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.faint, fontVariant: ['tabular-nums'] },
  box: { width: 24, height: 24, borderRadius: 4, borderWidth: 1.5, borderColor: '#c7c7cc', alignItems: 'center', justifyContent: 'center' },
  boxOn: { backgroundColor: colors.red, borderColor: colors.red },
  radio: { width: 24, height: 24, borderRadius: 12, borderWidth: 1.5, borderColor: '#c7c7cc' },
  radioOn: { borderWidth: 7, borderColor: colors.red },
  hint: { fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: colors.muted, backgroundColor: colors.wash, borderRadius: 6, paddingHorizontal: 12, paddingVertical: 9, overflow: 'hidden' },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  switchText: { flex: 1, gap: 2 },
  switchTitle: { fontFamily: fonts.bodyBold, fontSize: 15, color: INK },
  switchSub: { fontFamily: fonts.body, fontSize: 12.5, lineHeight: 17, color: colors.muted },
  sw: { width: 52, height: 32, borderRadius: 8, backgroundColor: '#e4e4e8', padding: 3 },
  swOn: { backgroundColor: colors.petrol },
  knob: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#ffffff',
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  knobOn: { transform: [{ translateX: 20 }] },
  foot: { paddingHorizontal: 16, paddingTop: 12, borderTopWidth: 1, borderTopColor: LINE, backgroundColor: colors.panel },
  show: { height: 54, borderRadius: 8, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'center' },
  showOff: { backgroundColor: colors.champagneDeep },
  showText: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.onRed },
});
