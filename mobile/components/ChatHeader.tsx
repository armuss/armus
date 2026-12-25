import Ionicons from '@expo/vector-icons/Ionicons';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, Easing, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import Photo from './Photo';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * The top of a chat (design 3, size B, in petrol): a band with a curved
 * lower edge. With a student's teacher it shows the teacher's photo in two
 * soft rings, the name, their country and whether they're online, and
 * three white buttons - Profil, Ders al, Derslerim. The photo and name
 * open the profile. It folds into a thin bar with a small photo while the
 * keyboard is open or older messages are being read (`compact`). Anyone
 * else (a teacher's student, ARMUS support) gets the thin bar only.
 *
 * The folding is only movement and fading (transform / opacity) on the
 * native driver: the band and its curve slide up as one piece, the big
 * section fades up, the thin bar fades in. Nothing is resized while it
 * runs, so it stays smooth on any phone while the list scrolls - it used
 * to animate the height on the JavaScript thread, which stuttered on
 * slower phones exactly when the list was busy.
 */

const BIG = 122;
const SMALL = 56;
// how far the curve hangs below the band
const SAG = 18;
// the band's colour (the chosen option 5)
const BAND = colors.petrol;
// the curve: the bottom of an ellipse 1.8 screens wide - a circle this
// tall, stretched sideways (a circle wider than the screen was a 2000px view)
const CURVE_HEIGHT = 220;
const CURVE_WIDE = 1.8;
const NATIVE = Platform.OS !== 'web';
// texts in a header of a fixed height: a very large system font size grows
// them only so far (they'd spill out of it otherwise)
const FONT_CAP = 1.25;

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
  action,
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
  /** a small button at the right of the thin bar (a teacher's "Engelle") */
  action?: { label: string; onPress: () => void } | null;
  compact: boolean;
  onBack: () => void;
}) {
  const t = useT();
  const { width } = useWindowDimensions();
  const folded = compact || !teacher;
  // 0: open, 1: folded
  const shrink = useRef(new Animated.Value(folded ? 1 : 0)).current;

  useEffect(() => {
    const to = folded ? 1 : 0;
    if (reduceMotion) {
      shrink.setValue(to);
      return;
    }
    Animated.timing(shrink, { toValue: to, duration: 300, easing: Easing.bezier(0.2, 0.8, 0.2, 1), useNativeDriver: NATIVE }).start(({ finished }) => {
      // the JavaScript side of the value, for parts drawn later
      if (finished) shrink.setValue(to);
    });
  }, [folded, shrink]);

  const avatar = (size: number) =>
    photo ? (
      <Photo uri={photo} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.champagne }} />
    ) : (
      <View style={[styles.fallback, { width: size, height: size, borderRadius: size / 2 }]}>
        <Text style={[styles.initial, { fontSize: size * 0.4 }]} maxFontSizeMultiplier={1}>
          {(name[0] || '?').toUpperCase()}
        </Text>
      </View>
    );

  return (
    <View style={[styles.wrap, { height: BIG + SAG }]} pointerEvents="box-none">
      {/* the band and its curve, sliding up together */}
      <Animated.View
        pointerEvents="none"
        style={[styles.band, { transform: [{ translateY: shrink.interpolate({ inputRange: [0, 1], outputRange: [0, SMALL - BIG] }) }] }]}
      >
        <View
          style={[
            styles.curve,
            {
              top: BIG + SAG - CURVE_HEIGHT,
              left: width / 2 - CURVE_HEIGHT / 2,
              transform: [{ scaleX: (width * CURVE_WIDE) / CURVE_HEIGHT }],
            },
          ]}
        />
      </Animated.View>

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
              transform: [{ translateY: shrink.interpolate({ inputRange: [0, 1], outputRange: [0, -18] }) }],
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
              <Text style={styles.name} numberOfLines={1} maxFontSizeMultiplier={FONT_CAP}>
                {name}
              </Text>
              <View style={styles.chips}>
                {!!teacher.country && (
                  <View style={styles.chip}>
                    <Text style={styles.chipText} numberOfLines={1} maxFontSizeMultiplier={FONT_CAP}>
                      {teacher.country.flag ? `${teacher.country.flag} ` : ''}
                      {teacher.country.name}
                    </Text>
                  </View>
                )}
                {teacher.online && (
                  <View style={styles.chip}>
                    <View style={styles.dot} />
                    <Text style={styles.chipText} numberOfLines={1} maxFontSizeMultiplier={FONT_CAP}>
                      {t("Çevrimiçi")}
                    </Text>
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
        style={[styles.mini, styles.miniRow, teacher ? { opacity: shrink.interpolate({ inputRange: [0.55, 1], outputRange: [0, 1], extrapolate: 'clamp' }) } : null]}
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
            <Text style={styles.miniName} numberOfLines={1} maxFontSizeMultiplier={FONT_CAP}>
              {name}
            </Text>
            {!!teacher?.online && (
              <Text style={styles.miniSub} numberOfLines={1} maxFontSizeMultiplier={FONT_CAP}>
                {t("Çevrimiçi")}
              </Text>
            )}
          </View>
          {!!teacher && <Ionicons name="chevron-forward" size={17} color="rgba(255,255,255,0.7)" />}
        </Pressable>
        {!!action && (
          <Pressable onPress={action.onPress} hitSlop={8} style={({ pressed }) => [styles.action, pressed && { opacity: 0.8 }]} accessibilityRole="button">
            <Text style={styles.actionText} numberOfLines={1} maxFontSizeMultiplier={FONT_CAP}>
              {action.label}
            </Text>
          </Pressable>
        )}
      </Animated.View>
    </View>
  );
}

function Pill({ icon, label, onPress }: { icon: keyof typeof Ionicons.glyphMap; label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.pill, pressed && styles.pillPressed]} accessibilityRole="button" accessibilityLabel={label}>
      <Ionicons name={icon} size={16} color={BAND} />
      {/* a narrow phone (320px) or a big font: the word shrinks to fit, never wraps */}
      <Text style={styles.pillText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} maxFontSizeMultiplier={FONT_CAP}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // see-through: only the band, the buttons and the bars take touches
  wrap: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 4 },
  band: { position: 'absolute', top: 0, left: 0, right: 0, height: BIG, backgroundColor: BAND },
  curve: { position: 'absolute', width: CURVE_HEIGHT, height: CURVE_HEIGHT, borderRadius: CURVE_HEIGHT / 2, backgroundColor: BAND },
  back: {
    position: 'absolute',
    left: 12,
    top: 8,
    width: 40,
    height: 40,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.16)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  who: { position: 'absolute', left: 62, right: 16, top: 2, flexDirection: 'row', alignItems: 'center', gap: 12 },
  ringOuter: { padding: 3, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.1)' },
  ringInner: { padding: 3, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.25)' },
  whoText: { flex: 1, minWidth: 0 },
  name: { fontFamily: fonts.tight, fontSize: 20, letterSpacing: -0.4, color: '#ffffff' },
  chips: { flexDirection: 'row', gap: 6, marginTop: 5 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 3, borderRadius: 8, backgroundColor: 'rgba(255,255,255,0.15)', flexShrink: 1 },
  chipText: { fontFamily: fonts.bodySemibold, fontSize: 12, color: '#ffffff', flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#7bd389' },
  pills: { position: 'absolute', left: 16, right: 16, top: 72, flexDirection: 'row', gap: 8 },
  pill: { flex: 1, minWidth: 0, height: 36, borderRadius: 8, backgroundColor: '#ffffff', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 8 },
  pillPressed: { transform: [{ scale: 0.96 }], backgroundColor: colors.champagne },
  pillText: { fontFamily: fonts.tightSemibold, fontSize: 13.5, color: BAND, flexShrink: 1 },
  mini: { position: 'absolute', left: 60, right: 16, top: 8, height: 40, justifyContent: 'center' },
  miniRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  miniWho: { flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 },
  action: { flexShrink: 0, height: 32, paddingHorizontal: 12, borderRadius: 8, backgroundColor: 'rgba(255,255,255,0.16)', justifyContent: 'center' },
  actionText: { fontFamily: fonts.bodySemibold, fontSize: 13, color: '#ffffff' },
  miniName: { fontFamily: fonts.tight, fontSize: 17, letterSpacing: -0.3, color: '#ffffff' },
  miniSub: { fontFamily: fonts.body, fontSize: 12, color: 'rgba(255,255,255,0.75)', marginTop: 1 },
  fallback: { backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center' },
  initial: { fontFamily: fonts.tight, color: BAND },
});
