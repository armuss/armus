import Ionicons from '@expo/vector-icons/Ionicons';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { trialPrice } from '../lib/bookings';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * "Deneme dersinin süresini seç": opened by "Deneme dersi rezerve et" on a
 * teacher's profile - 25 minutes (half the price) or 50 (migration_137.sql).
 * A sheet that rises from the bottom over a dimmed page; the choice goes
 * on to the booking screen.
 */

const NATIVE = Platform.OS !== 'web';
const INK = '#141416';

export default function TrialLengthSheet({
  visible,
  lessonPrice,
  onPick,
  onClose,
}: {
  visible: boolean;
  /** the teacher's 50-minute price */
  lessonPrice: number;
  onPick: (minutes: 25 | 50) => void;
  onClose: () => void;
}) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const progress = useRef(new Animated.Value(0)).current;
  const [reduce, setReduce] = useState(false);
  const leaving = useRef(false);

  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled()
      .then(setReduce)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!visible) return;
    leaving.current = false;
    progress.setValue(reduce ? 1 : 0);
    if (!reduce) {
      Animated.timing(progress, { toValue: 1, duration: 380, easing: Easing.bezier(0.2, 0.8, 0.2, 1), useNativeDriver: NATIVE }).start();
    }
  }, [visible, reduce, progress]);

  // slides back down, then hands over
  function leave(then: () => void) {
    if (leaving.current) return;
    leaving.current = true;
    if (reduce) {
      then();
      return;
    }
    Animated.timing(progress, { toValue: 0, duration: 220, easing: Easing.in(Easing.cubic), useNativeDriver: NATIVE }).start(() => then());
  }

  const options: { minutes: 25 | 50; icon: keyof typeof Ionicons.glyphMap; title: string; text: string }[] = [
    { minutes: 25, icon: 'flash', title: t("25 dakika"), text: t("Öğretmeninle tanış, hedeflerini ve öğrenme planını konuş") },
    { minutes: 50, icon: 'easel-outline', title: t("50 dakika"), text: t("25 dakikalık dersteki her şey, üstüne öğrenmeye başla") },
  ];

  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onRequestClose={() => leave(onClose)}>
      <Pressable style={StyleSheet.absoluteFill} onPress={() => leave(onClose)} accessibilityRole="button" accessibilityLabel={t("Kapat")}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.dim, { opacity: progress }]} />
      </Pressable>
      <Animated.View
        style={[
          styles.sheet,
          { paddingBottom: Math.max(insets.bottom, 16) + 18 },
          { transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [520, 0] }) }] },
        ]}
      >
        <Pressable onPress={() => leave(onClose)} style={styles.close} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("Kapat")}>
          <Ionicons name="close" size={28} color={INK} />
        </Pressable>
        <Text style={styles.title} accessibilityRole="header">
          {t("Deneme dersinin süresini seç")}
        </Text>
        <View style={styles.options}>
          {options.map((o, i) => (
            <Animated.View
              key={o.minutes}
              style={{
                opacity: progress.interpolate({ inputRange: [0, 0.5 + i * 0.15, 1], outputRange: [0, 0, 1], extrapolate: 'clamp' }),
                transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [14 + i * 8, 0] }) }],
              }}
            >
              <Pressable
                onPress={() => leave(() => onPick(o.minutes))}
                style={({ pressed }) => [styles.option, pressed && styles.optionPressed]}
                accessibilityRole="button"
                accessibilityLabel={`${o.title}, ₺${trialPrice(lessonPrice, o.minutes)}`}
              >
                <Ionicons name={o.icon} size={28} color={INK} />
                <View style={styles.optionHead}>
                  <Text style={styles.optionTitle}>{o.title}</Text>
                  <Text style={styles.optionPrice}>₺{trialPrice(lessonPrice, o.minutes)}</Text>
                </View>
                <Text style={styles.optionText}>{o.text}</Text>
              </Pressable>
            </Animated.View>
          ))}
        </View>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  dim: { backgroundColor: 'rgba(20,20,22,0.45)' },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#ffffff',
    borderTopLeftRadius: 10,
    borderTopRightRadius: 10,
    paddingHorizontal: 16,
    paddingTop: 18,
  },
  close: { alignSelf: 'flex-end', width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  title: { marginTop: 4, fontFamily: fonts.tight, fontSize: 30, lineHeight: 35, letterSpacing: -1, color: INK },
  options: { marginTop: 22, gap: 12 },
  option: {
    borderWidth: 2,
    borderColor: '#dcdce0',
    borderRadius: 6,
    padding: 18,
    gap: 6,
    backgroundColor: '#ffffff',
  },
  optionPressed: { borderColor: colors.red, backgroundColor: '#fdf6f6' },
  optionHead: { flexDirection: 'row', alignItems: 'baseline', gap: 10, marginTop: 4 },
  optionTitle: { fontFamily: fonts.tightBold, fontSize: 18, color: INK },
  optionPrice: { fontFamily: fonts.bodyBold, fontSize: 15, color: colors.red },
  optionText: { fontFamily: fonts.body, fontSize: 16, lineHeight: 23, color: INK },
});
