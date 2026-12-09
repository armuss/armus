import Ionicons from '@expo/vector-icons/Ionicons';
import { BlurView } from 'expo-blur';
import { useEffect, useRef } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { REACTIONS } from '../lib/messages';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * What opens when a message is held (design 2): the conversation behind
 * frosts over, the message itself lifts a little where it was, a white
 * capsule of emoji reactions rises above it and a small menu of what can
 * be done with it opens below - Yanıtla, Kopyala, and on your own message
 * Düzenle and Sil. Near the top or bottom of the screen the three move
 * together to fit. Only transform and opacity animate (native driver).
 * Real blur on iPhone; a soft light veil on Android, where blur isn't
 * reliable on every phone.
 */

const NATIVE = Platform.OS !== 'web';
const INK = '#141416';
const CAPSULE_H = 52;
const ROW_H = 46;
const GAP = 10;

let reduceMotion = false;
AccessibilityInfo.isReduceMotionEnabled()
  .then((on) => {
    reduceMotion = on;
  })
  .catch(() => {});

export type MenuAction = { key: string; label: string; icon: keyof typeof Ionicons.glyphMap; destructive?: boolean };

export default function MessageMenu({
  anchor,
  mine,
  bubbleStyle,
  children,
  myReaction,
  canReact,
  actions,
  onReact,
  onAction,
  onClose,
}: {
  /** where the held message is on screen (measureInWindow) */
  anchor: { x: number; y: number; width: number; height: number };
  mine: boolean;
  /** the bubble's own look (colour, radius, padding) for the lifted copy */
  bubbleStyle: StyleProp<ViewStyle>;
  /** what's inside the bubble */
  children: React.ReactNode;
  myReaction: string | null;
  canReact: boolean;
  actions: MenuAction[];
  onReact: (emoji: string) => void;
  onAction: (key: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width: W, height: H } = useWindowDimensions();
  const show = useRef(new Animated.Value(0)).current;
  const leaving = useRef(false);

  useEffect(() => {
    if (reduceMotion) {
      show.setValue(1);
      return;
    }
    Animated.spring(show, { toValue: 1, friction: 7, tension: 90, useNativeDriver: NATIVE }).start();
  }, [show]);

  // closes, then hands over (an action runs once the menu is gone)
  function leave(then?: () => void) {
    if (leaving.current) return;
    leaving.current = true;
    const done = () => {
      onClose();
      then?.();
    };
    if (reduceMotion) {
      done();
      return;
    }
    Animated.timing(show, { toValue: 0, duration: 160, easing: Easing.in(Easing.quad), useNativeDriver: NATIVE }).start(done);
  }

  // where the three go: the message stays where it was unless the
  // capsule above or the menu below wouldn't fit - then all move together
  const previewH = Math.min(anchor.height, H * 0.42);
  const menuH = actions.length * ROW_H;
  const above = canReact ? CAPSULE_H + GAP : 0;
  const minTop = insets.top + 12 + above;
  const maxTop = H - insets.bottom - 12 - menuH - GAP - previewH;
  const top = Math.max(minTop, Math.min(anchor.y, Math.max(minTop, maxTop)));
  const shift = anchor.y - top;
  const side = mine ? { right: Math.max(12, W - (anchor.x + anchor.width)) } : { left: Math.max(12, anchor.x) };

  const fade = show.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolate: 'clamp' });
  const pop = (from: number) => show.interpolate({ inputRange: [0, 1], outputRange: [from, 1] });

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={() => leave()}>
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: fade }]}>
        {Platform.OS === 'ios' ? (
          <BlurView intensity={28} tint="light" style={StyleSheet.absoluteFill} />
        ) : null}
        <Pressable
          style={[StyleSheet.absoluteFill, Platform.OS === 'ios' ? styles.veilIos : styles.veil]}
          onPress={() => leave()}
          accessibilityRole="button"
          accessibilityLabel={t("Kapat")}
        />
      </Animated.View>

      {/* the message, lifted where it was */}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.lifted,
          bubbleStyle,
          { position: 'absolute', left: anchor.x, top, width: anchor.width, maxHeight: previewH, overflow: 'hidden' },
          {
            transform: [
              { translateY: show.interpolate({ inputRange: [0, 1], outputRange: [shift, 0] }) },
              { scale: show.interpolate({ inputRange: [0, 1], outputRange: [1, 1.04] }) },
            ],
          },
        ]}
      >
        {children}
      </Animated.View>

      {/* the reactions above it */}
      {canReact && (
        <Animated.View
          style={[
            styles.capsule,
            side,
            { top: top - GAP - CAPSULE_H, opacity: fade, transform: [{ translateY: pop(10) }, { scale: pop(0.6) }] },
          ]}
        >
          {REACTIONS.map((emoji) => (
            <Pressable
              key={emoji}
              onPress={() => leave(() => onReact(emoji))}
              style={({ pressed }) => [styles.emoji, myReaction === emoji && styles.emojiOn, pressed && styles.emojiPressed]}
              accessibilityRole="button"
              accessibilityLabel={emoji}
              accessibilityState={{ selected: myReaction === emoji }}
            >
              <Text style={styles.emojiText} maxFontSizeMultiplier={1}>
                {emoji}
              </Text>
            </Pressable>
          ))}
        </Animated.View>
      )}

      {/* what can be done with it, below */}
      {actions.length > 0 && (
        <Animated.View style={[styles.menu, side, { top: top + previewH + GAP, opacity: fade, transform: [{ scale: pop(0.85) }] }]}>
          {actions.map((a, i) => (
            <Pressable
              key={a.key}
              onPress={() => leave(() => onAction(a.key))}
              style={({ pressed }) => [styles.row, i > 0 && styles.rowLine, pressed && { backgroundColor: colors.champagne }]}
              accessibilityRole="button"
            >
              <Text style={[styles.rowText, a.destructive && styles.red]} maxFontSizeMultiplier={1.3}>
                {a.label}
              </Text>
              <Ionicons name={a.icon} size={19} color={a.destructive ? colors.error : colors.champagneText} />
            </Pressable>
          ))}
        </Animated.View>
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  veil: { backgroundColor: 'rgba(245,245,246,0.9)' },
  veilIos: { backgroundColor: 'rgba(245,245,246,0.35)' },
  lifted: {
    shadowColor: '#000',
    shadowOpacity: 0.22,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 10,
  },
  capsule: {
    position: 'absolute',
    height: CAPSULE_H,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 7,
    borderRadius: CAPSULE_H / 2,
    backgroundColor: '#ffffff',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 8,
  },
  emoji: { width: 38, height: 38, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  emojiOn: { backgroundColor: colors.petrolSoft },
  emojiPressed: { transform: [{ scale: 1.25 }, { translateY: -3 }] },
  emojiText: { fontSize: 23 },
  menu: {
    position: 'absolute',
    width: 220,
    borderRadius: 8,
    backgroundColor: '#ffffff',
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 8,
  },
  row: { height: ROW_H, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14 },
  rowLine: { borderTopWidth: 1, borderTopColor: '#f0f0f2' },
  rowText: { fontFamily: fonts.body, fontSize: 15.5, color: INK },
  red: { color: colors.error },
});
