import { Ionicons } from '@expo/vector-icons';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, Easing, Image, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * The top of a chat (design 3, size B, in petrol): a band with a curved lower
 * edge. With a student's teacher it shows the teacher's photo in two soft
 * rings, the name, their country and whether they're online, and three
 * white buttons - Profil, Ders al, Derslerim. The photo and name open the
 * profile. It folds into a thin bar with a small photo while the keyboard
 * is open or older messages are being read (`compact`). Anyone else (a
 * teacher's student, ARMUS support) gets the thin bar only.
 */

const BIG = 122;
const SMALL = 56;
// how far the curve hangs below the band
const SAG = 18;
// the band's colour (the chosen option 5)
const BAND = colors.petrol;

/**
 * The header lies over the message list (so folding it never resizes the
 * list - resizing it moved the list, which folded / unfolded the header
 * again, over and over): the space the list leaves free above its first
 * message.
 */
export function chatHeaderSpace(big: boolean) {
  return (big ? BIG : SMALL) + SAG;
}

let reduceMotion = false;
AccessibilityInfo.isReduceMotionEnabled()
  .then((on) => {
    reduceMotion = on;
  })
  .catch(() => {});

export default function ChatHeader({
  name,
  photo,
  teacher,
  compact,
  onBack,
}: {
  name: string;
  photo?: string;
  /** only for a student's approved teacher: what the big section needs */
  teacher: {
    country: { name: string; flag: string | null } | null;
    online: boolean;
    onProfile: () => void;
    onBook: () => void;
    onLessons: () => void;
  } | null;
  compact: boolean;
  onBack: () => void;
}) {
  const t = useT();
  const { width } = useWindowDimensions();
  const folded = compact || !teacher;
  const shrink = useRef(new Animated.Value(folded ? 1 : 0)).current;

  useEffect(() => {
    if (reduceMotion) {
      shrink.setValue(folded ? 1 : 0);
      return;
    }
    // the height can't run on the native driver, so neither does the rest of it
    Animated.timing(shrink, { toValue: folded ? 1 : 0, duration: 320, easing: Easing.bezier(0.2, 0.8, 0.2, 1), useNativeDriver: false }).start();
  }, [folded, shrink]);

  // the curve: the bottom of a circle much wider than the screen
  const radius = (width * width) / 4 / (2 * SAG) + SAG / 2;
  const height = shrink.interpolate({ inputRange: [0, 1], outputRange: [BIG, SMALL] });
  const arcTop = shrink.interpolate({ inputRange: [0, 1], outputRange: [BIG + SAG - 2 * radius, SMALL + SAG - 2 * radius] });

  const avatar = (size: number) =>
    photo ? (
      <Image source={{ uri: photo }} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.champagne }} />
    ) : (
      <View style={[styles.fallback, { width: size, height: size, borderRadius: size / 2 }]}>
        <Text style={[styles.initial, { fontSize: size * 0.4 }]}>{(name[0] || '?').toUpperCase()}</Text>
      </View>
    );

  return (
    <Animated.View style={[styles.wrap, { height }]}>
      <Animated.View pointerEvents="none" style={[styles.arc, { width: radius * 2, height: radius * 2, borderRadius: radius, left: width / 2 - radius, top: arcTop }]} />

      <Pressable onPress={onBack} style={styles.back} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("Geri")}>
        <Ionicons name="arrow-back" size={22} color="#ffffff" />
      </Pressable>

      {/* the big section */}
      {!!teacher && (
        <Animated.View
          pointerEvents={folded ? 'none' : 'box-none'}
          style={[
            StyleSheet.absoluteFill,
            {
              opacity: shrink.interpolate({ inputRange: [0, 0.45], outputRange: [1, 0], extrapolate: 'clamp' }),
              transform: [{ translateY: shrink.interpolate({ inputRange: [0, 1], outputRange: [0, -10] }) }],
            },
          ]}
        >
          <Pressable
            onPress={teacher.onProfile}
            style={({ pressed }) => [styles.who, pressed && { opacity: 0.8 }]}
            accessibilityRole="button"
            accessibilityHint={t("Profili aç")}
          >
            <View style={styles.ringOuter}>
              <View style={styles.ringInner}>{avatar(46)}</View>
            </View>
            <View style={styles.whoText}>
              <Text style={styles.name} numberOfLines={1}>
                {name}
              </Text>
              <View style={styles.chips}>
                {!!teacher.country && (
                  <View style={styles.chip}>
                    <Text style={styles.chipText} numberOfLines={1}>
                      {teacher.country.flag ? `${teacher.country.flag} ` : ''}
                      {teacher.country.name}
                    </Text>
                  </View>
                )}
                {teacher.online && (
                  <View style={styles.chip}>
                    <View style={styles.dot} />
                    <Text style={styles.chipText}>{t("Çevrimiçi")}</Text>
                  </View>
                )}
              </View>
            </View>
          </Pressable>
          <View style={styles.pills}>
            <Pill icon="person-outline" label={t("Profil")} onPress={teacher.onProfile} />
            <Pill icon="calendar-outline" label={t("Ders al")} onPress={teacher.onBook} />
            <Pill icon="book-outline" label={t("Derslerim")} onPress={teacher.onLessons} />
          </View>
        </Animated.View>
      )}

      {/* the thin bar */}
      <Animated.View
        pointerEvents={folded ? 'box-none' : 'none'}
        style={[styles.mini, { opacity: teacher ? shrink.interpolate({ inputRange: [0.55, 1], outputRange: [0, 1], extrapolate: 'clamp' }) : 1 }]}
      >
        <Pressable
          onPress={teacher?.onProfile}
          disabled={!teacher}
          style={({ pressed }) => [styles.miniWho, pressed && !!teacher && { opacity: 0.8 }]}
          accessibilityRole={teacher ? 'button' : undefined}
          accessibilityHint={teacher ? t("Profili aç") : undefined}
        >
          {avatar(36)}
          <View style={{ flexShrink: 1 }}>
            <Text style={styles.miniName} numberOfLines={1}>
              {name}
            </Text>
            {!!teacher?.online && <Text style={styles.miniSub}>{t("Çevrimiçi")}</Text>}
          </View>
          {!!teacher && <Ionicons name="chevron-forward" size={17} color="rgba(255,255,255,0.7)" />}
        </Pressable>
      </Animated.View>
    </Animated.View>
  );
}

function Pill({ icon, label, onPress }: { icon: keyof typeof Ionicons.glyphMap; label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.pill, pressed && styles.pillPressed]} accessibilityRole="button">
      <Ionicons name={icon} size={16} color={BAND} />
      <Text style={styles.pillText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 4, backgroundColor: BAND },
  arc: { position: 'absolute', backgroundColor: BAND },
  back: {
    position: 'absolute',
    left: 12,
    top: 8,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.16)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  who: { position: 'absolute', left: 62, right: 16, top: 2, flexDirection: 'row', alignItems: 'center', gap: 12 },
  ringOuter: { padding: 3, borderRadius: 32, backgroundColor: 'rgba(255,255,255,0.1)' },
  ringInner: { padding: 3, borderRadius: 29, backgroundColor: 'rgba(255,255,255,0.25)' },
  whoText: { flex: 1, minWidth: 0 },
  name: { fontFamily: fonts.tight, fontSize: 20, letterSpacing: -0.4, color: '#ffffff' },
  chips: { flexDirection: 'row', gap: 6, marginTop: 5 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 3, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.15)', flexShrink: 1 },
  chipText: { fontFamily: fonts.bodySemibold, fontSize: 12, color: '#ffffff' },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#7bd389' },
  pills: { position: 'absolute', left: 16, right: 16, top: 72, flexDirection: 'row', gap: 8 },
  pill: { flex: 1, height: 36, borderRadius: 18, backgroundColor: '#ffffff', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  pillPressed: { transform: [{ scale: 0.96 }], backgroundColor: colors.champagne },
  pillText: { fontFamily: fonts.tightSemibold, fontSize: 13.5, color: BAND },
  mini: { position: 'absolute', left: 60, right: 16, top: 8, height: 40, justifyContent: 'center' },
  miniWho: { flexDirection: 'row', alignItems: 'center', gap: 10, alignSelf: 'flex-start', maxWidth: '100%' },
  miniName: { fontFamily: fonts.tight, fontSize: 17, letterSpacing: -0.3, color: '#ffffff' },
  miniSub: { fontFamily: fonts.body, fontSize: 12, color: 'rgba(255,255,255,0.75)', marginTop: 1 },
  fallback: { backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center' },
  initial: { fontFamily: fonts.tight, color: BAND },
});
