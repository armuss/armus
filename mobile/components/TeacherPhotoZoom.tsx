import Ionicons from '@expo/vector-icons/Ionicons';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, Easing, Modal, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { TeacherCountry } from '../lib/countries';
import { useT } from '../lib/i18n';
import type { Teacher } from '../lib/teachers-data';
import { colors, fonts } from '../lib/theme';
import { TeacherPhoto } from './TeacherCard';

export type ZoomOrigin = { x: number; y: number; width: number; height: number };

const NATIVE = Platform.OS !== 'web';
const INK = '#141416';
const RING = 6;

/**
 * The teacher's photo opened large (teacher profile, design 3): it grows
 * out of the small photo on the profile into a big square in the middle,
 * over a whitened page, with the country's flag on its corner and the name
 * and country under it. A tap anywhere (or back) shrinks it back.
 *
 * Only transforms and opacity move, so it runs on the native driver.
 */
export default function TeacherPhotoZoom({
  teacher,
  name,
  country,
  origin,
  onClose,
}: {
  teacher: Teacher;
  name: string;
  country: TeacherCountry | null;
  /** where the small photo is on the screen; null: closed */
  origin: ZoomOrigin | null;
  onClose: () => void;
}) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const progress = useRef(new Animated.Value(0)).current;
  const closing = useRef(false);
  const reduceMotion = useRef(false);
  const visible = !!origin;

  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        reduceMotion.current = on;
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!visible) return;
    closing.current = false;
    progress.setValue(0);
    Animated.timing(progress, {
      toValue: 1,
      duration: reduceMotion.current ? 160 : 320,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: NATIVE,
    }).start();
  }, [visible, progress]);

  function close() {
    if (closing.current) return;
    closing.current = true;
    Animated.timing(progress, {
      toValue: 0,
      duration: reduceMotion.current ? 140 : 240,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: NATIVE,
    }).start(() => onClose());
  }

  // the big square: as wide as fits with a margin, a little above the middle
  const size = Math.min(width - 76, 380);
  const left = (width - size) / 2;
  const top = Math.max(insets.top + 96, height * 0.42 - size / 2 - 40);

  // it starts exactly over the small photo: moved there and scaled down
  // (moved first, then scaled about its own middle)
  const from = origin && origin.width > 0 ? origin : { x: left + size * 0.35, y: top + size * 0.35, width: size * 0.3, height: size * 0.3 };
  const dx = from.x + from.width / 2 - (left + size / 2);
  const dy = from.y + from.height / 2 - (top + size / 2);
  const grow = reduceMotion.current
    ? []
    : [
        { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [dx, 0] }) },
        { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [dy, 0] }) },
        { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [from.width / size, 1] }) },
      ];
  const late = progress.interpolate({ inputRange: [0, 0.6, 1], outputRange: [0, 0, 1] });

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onRequestClose={close}>
      <Pressable style={StyleSheet.absoluteFill} onPress={close} accessibilityRole="button" accessibilityLabel={t("Kapat")}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.wash, { opacity: progress }]} />
      </Pressable>

      <Animated.View
        pointerEvents="none"
        style={[styles.photoWrap, { left, top, width: size, height: size, opacity: reduceMotion.current ? progress : 1, transform: grow }]}
      >
        <TeacherPhoto teacher={teacher} style={{ width: size - RING * 2, height: size - RING * 2, borderRadius: 8 }} initialsSize={64} />
        {!!country?.flag && (
          <View style={styles.flagBadge}>
            <Text style={styles.flagText}>{country.flag}</Text>
          </View>
        )}
      </Animated.View>

      <Animated.View pointerEvents="none" style={[styles.caption, { top: top + size + 30, opacity: late }]}>
        <Text style={styles.name} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
          {name}
        </Text>
        {!!country && (
          <View style={styles.countryRow}>
            <Ionicons name="location-outline" size={16} color="#3a3a40" />
            <Text style={styles.countryText}>{country.name}</Text>
          </View>
        )}
      </Animated.View>

      <Animated.View style={[styles.closeWrap, { top: insets.top + 8, opacity: late }]}>
        <Pressable onPress={close} style={styles.closeBtn} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("Kapat")}>
          <Ionicons name="close" size={22} color={INK} />
        </Pressable>
      </Animated.View>

      <Animated.Text pointerEvents="none" style={[styles.hint, { bottom: insets.bottom + 24, opacity: late }]}>
        {t("Kapatmak için herhangi bir yere dokun")}
      </Animated.Text>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wash: { backgroundColor: 'rgba(255,255,255,0.95)' },
  photoWrap: {
    position: 'absolute',
    padding: RING,
    borderRadius: 8 + RING,
    backgroundColor: '#ffffff',
    shadowColor: '#000000',
    shadowOpacity: 0.28,
    shadowRadius: 30,
    shadowOffset: { width: 0, height: 18 },
    elevation: 16,
  },
  flagBadge: {
    position: 'absolute',
    right: -12,
    bottom: -12,
    width: 54,
    height: 54,
    borderRadius: 27,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOpacity: 0.2,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  flagText: { fontSize: 30, lineHeight: 36 },
  caption: { position: 'absolute', left: 24, right: 24, alignItems: 'center' },
  name: { fontFamily: fonts.tight, fontSize: 30, letterSpacing: -1, color: INK },
  countryRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 6 },
  countryText: { fontFamily: fonts.bodySemibold, fontSize: 15, color: '#3a3a40' },
  closeWrap: { position: 'absolute', right: 14 },
  closeBtn: { width: 40, height: 40, borderRadius: 10, backgroundColor: '#f0f0f2', alignItems: 'center', justifyContent: 'center' },
  hint: { position: 'absolute', left: 24, right: 24, textAlign: 'center', fontFamily: fonts.bodyMedium, fontSize: 12.5, color: colors.faint },
});
