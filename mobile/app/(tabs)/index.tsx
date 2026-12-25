import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Ionicons from '@expo/vector-icons/Ionicons';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { tap } from '../../lib/haptics';
import Band, { ScrollBand, useBandFit } from '../../components/Band';
import { EMPTY_FILTERS, FilterBar, applyFilters, hasActiveFilters, type Filters } from '../../components/ExploreFilters';
import { useTeacherActions } from '../../components/TeacherActions';
import TeacherCard from '../../components/TeacherCard';
import TeacherHome from '../../components/TeacherHome';
import { useAuth } from '../../lib/auth';
import { getFavorites, setFavorite } from '../../lib/favorites';
import { isTeacherOnline, loadMarketplaceTeachers } from '../../lib/teachers';
import type { Teacher } from '../../lib/teachers-data';
import { colors, fonts, radius } from '../../lib/theme';
import { useT } from '../../lib/i18n';


export default function Home() {
  const { profile } = useAuth();
  return profile?.role === 'teacher' ? <TeacherHome /> : <StudentBrowse />;
}

function StudentBrowse() {
  const t = useT();
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  // search + filters (design A): the website's filters, one chip each
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  // from the level test's result (app/level-test.tsx): Keşfet opens with
  // that level picked, then the link's level is dropped so it isn't
  // picked again over the student's own changes
  const { level: levelParam } = useLocalSearchParams<{ level?: string }>();
  useEffect(() => {
    if (!levelParam || !['Başlangıç', 'Orta', 'İleri'].includes(levelParam)) return;
    setFilters((f) => ({ ...f, levels: [levelParam] }));
    router.setParams({ level: undefined });
  }, [levelParam]);
  const [favoriteIds, setFavoriteIds] = useState<string[]>([]);
  // the real teachers couldn't be read (no connection) - only the demo
  // teachers are in the list, so it says so instead of passing for all
  const [incomplete, setIncomplete] = useState(false);
  const favoritesOnly = filters.favoritesOnly;
  // the band reaches past the chips however tall the title and search grow
  const [bandH, bandLayout] = useBandFit(196, 2);
  // the card's trial / lesson and message buttons (as on the profile)
  const actions = useTeacherActions();
  const { refreshTrials } = actions;
  // the online dots come from a timestamp (isTeacherOnline): redrawn every
  // minute like teachers.html, not frozen at whenever the list loaded
  const [minute, setMinute] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setMinute((m) => m + 1), 60 * 1000);
    return () => clearInterval(id);
  }, []);

  // the tab reloads on every visit: an older, slower load finishing after
  // a newer one put the older list back
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const list = await loadMarketplaceTeachers();
    // read after the network: a heart tapped while the list was loading
    // flipped back when an earlier read of the favourites landed
    const favorites = await getFavorites();
    if (seq !== loadSeq.current) return;
    setTeachers(list.teachers);
    setIncomplete(!list.complete);
    setFavoriteIds(favorites);
    setLoading(false);
    setRefreshing(false);
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
      // back from booking a trial: that teacher's card now offers a lesson
      refreshTrials();
    }, [load, refreshTrials])
  );

  // the heart changes at once, and storage gets the state the heart shows -
  // a double tap waiting on the old toggle could list a teacher twice
  function handleToggleFavorite(teacherId: string) {
    const on = !favoriteIds.includes(teacherId);
    tap();
    setFavoriteIds((prev) => (on ? [...prev.filter((id) => id !== teacherId), teacherId] : prev.filter((id) => id !== teacherId)));
    setFavorite(teacherId, on);
  }

  const filtered = useMemo(() => applyFilters(teachers, filters, favoriteIds), [teachers, filters, favoriteIds]);
  const listExtra = useMemo(
    () => ({ t, minute, trials: actions.trialIds, messaging: actions.messagingId }),
    [t, minute, actions.trialIds, actions.messagingId]
  );

  const activeFilters = hasActiveFilters(filters);
  // "no favourites yet" only when there are none to show - not when the
  // heart filter is on together with a search or filter that hides them
  const hasFavorites = teachers.some((x) => favoriteIds.includes(x.id));

  function clearFilters() {
    setFilters((f) => ({ ...EMPTY_FILTERS, sort: f.sort }));
  }

  if (loading) {
    return (
      <View style={styles.screen}>
        <Band height={150} />
        <SafeAreaView style={[styles.safe, styles.centered]} edges={['top']}>
          <ActivityIndicator color={colors.red} />
        </SafeAreaView>
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.safeRed} edges={['top']}>
      <FlatList
        extraData={listExtra}
        style={styles.list}
        data={filtered}
        keyExtractor={(item) => item.id}
        initialNumToRender={5}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              load();
            }}
            tintColor={colors.red}
          />
        }
        ListHeaderComponent={
          <View>
            {/* the red band reaches under the title, the search and the filter chips */}
            <ScrollBand height={bandH} />
            <View onLayout={bandLayout}>
            <View style={styles.head}>
              <Text style={styles.title}>{t("Keşfet")}</Text>
              <Pressable
                onPress={() => setFilters((f) => ({ ...f, favoritesOnly: !f.favoritesOnly }))}
                style={[styles.roundBtn, favoritesOnly && styles.roundBtnOn]}
                accessibilityRole="button"
                accessibilityState={{ selected: favoritesOnly }}
                accessibilityLabel={t("Favorilerim")}
              >
                <Ionicons name={favoritesOnly ? 'heart' : 'heart-outline'} size={19} color={favoritesOnly ? colors.onRed : colors.ink} />
              </Pressable>
            </View>

            <FilterBar filters={filters} onChange={setFilters} teachers={teachers} favoriteIds={favoriteIds} />
            </View>

            <View style={styles.countRow}>
              <Text style={styles.countText}>{t("{0} öğretmen", filtered.length)}</Text>
              {activeFilters && (
                <Pressable onPress={clearFilters} hitSlop={8}>
                  <Text style={styles.countClear}>{t("Filtreleri temizle")}</Text>
                </Pressable>
              )}
            </View>
            {incomplete && (
              <View style={styles.failRow}>
                <Ionicons name="cloud-offline-outline" size={16} color={colors.red} />
                <Text style={styles.failText}>{t("Bazı öğretmenler yüklenemedi.")}</Text>
                <Pressable
                  onPress={() => {
                    setRefreshing(true);
                    load();
                  }}
                  hitSlop={8}
                  disabled={refreshing}
                >
                  <Text style={styles.countClear}>{t("Tekrar dene")}</Text>
                </Pressable>
              </View>
            )}
          </View>
        }
        renderItem={({ item }) => (
          <TeacherCard
            teacher={item}
            online={isTeacherOnline(item)}
            onPress={() => router.push(`/teacher/${item.id}`)}
            isFavorite={favoriteIds.includes(item.id)}
            onToggleFavorite={() => handleToggleFavorite(item.id)}
            trialTaken={actions.trialIds.includes(item.id)}
            onBook={() => actions.book(item)}
            onMessage={actions.canMessage(item) ? () => actions.message(item) : undefined}
            messaging={actions.messagingId === item.id}
          />
        )}
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Text style={styles.empty}>
              {favoritesOnly && !hasFavorites
                ? t("Henüz favori öğretmenin yok. Bir öğretmenin kartındaki kalbe dokunarak ekleyebilirsin.")
                : t("Aramanla eşleşen öğretmen bulunamadı.")}
            </Text>
            {activeFilters && (
              <Pressable onPress={clearFilters} style={styles.emptyBtn}>
                <Text style={styles.emptyBtnText}>{t("Filtreyi temizle")}</Text>
              </Pressable>
            )}
          </View>
        }
      />
      {actions.sheet}
    </SafeAreaView>
  );
}

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={[styles.chip, active && styles.chipActive]}>
      <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  countRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 10, marginLeft: 2 },
  countText: { fontFamily: fonts.bodyExtraBold, fontSize: 12.5, color: colors.ink },
  countClear: { fontFamily: fonts.bodyBold, fontSize: 12.5, color: colors.red, textDecorationLine: 'underline' },
  failRow: { flexDirection: 'row', alignItems: 'center', gap: 7, marginBottom: 10, marginLeft: 2 },
  failText: { flexShrink: 1, fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.muted },
  screen: { flex: 1, backgroundColor: colors.bg },
  safe: { flex: 1, backgroundColor: 'transparent' },
  // the status bar area is white; the list paints the ground and carries the band
  safeRed: { flex: 1, backgroundColor: colors.header },
  list: { flex: 1, backgroundColor: colors.bg },
  centered: { alignItems: 'center', justifyContent: 'center' },
  listContent: { paddingHorizontal: 16, paddingBottom: 20 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 6, marginBottom: 12 },
  title: { fontFamily: fonts.display, fontSize: 26, color: colors.ink, letterSpacing: -0.8 },
  roundBtn: {
    width: 42,
    height: 42,
    borderRadius: 6,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roundBtnOn: { backgroundColor: colors.red, borderColor: colors.red },
  searchBlock: { marginBottom: 12, gap: 10 },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.panel,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    height: 48,
  },
  search: { flex: 1, height: '100%', fontFamily: fonts.bodyMedium, fontSize: 15, color: colors.ink },
  sortRow: { flexDirection: 'row', alignItems: 'center', gap: 7, flexWrap: 'wrap' },
  sortLabel: { fontFamily: fonts.bodyBold, fontSize: 12, color: colors.muted, letterSpacing: 0.5, textTransform: 'uppercase', marginRight: 2 },
  chips: { marginHorizontal: -16, marginBottom: 12 },
  chipsInner: { paddingHorizontal: 16, gap: 7 },
  // the chips sit on the white band: white with a hairline, the picked one solid red
  chip: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 13,
    paddingVertical: 7,
  },
  chipActive: { backgroundColor: colors.red, borderColor: colors.red },
  chipText: { fontFamily: fonts.bodyBold, fontSize: 13, color: colors.ink },
  chipTextActive: { color: colors.onRed },
  emptyBox: { alignItems: 'center', marginTop: 40, gap: 14, paddingHorizontal: 20 },
  empty: { fontFamily: fonts.bodyMedium, fontSize: 14, lineHeight: 20, color: colors.muted, textAlign: 'center' },
  emptyBtn: { backgroundColor: colors.dark, borderRadius: 6, paddingHorizontal: 18, paddingVertical: 12 },
  emptyBtnText: { fontFamily: fonts.bodyBold, fontSize: 14, color: colors.onRed },
});
