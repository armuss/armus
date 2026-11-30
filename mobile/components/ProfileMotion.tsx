import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, Easing, Platform, StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';

import { colors } from '../lib/theme';

/**
 * The teacher profile's motion (design 1, "red curtain"): a heading is
 * uncovered by a red bar that sweeps across it the first time its section
 * scrolls into view, and the section's content rises or slides in after
 * it. Transforms and opacity only (native driver). With "reduce motion"
 * on, everything is simply there.
 */

const NATIVE = Platform.OS !== 'web';

let reduceMotion = false;
AccessibilityInfo.isReduceMotionEnabled()
  .then((on) => {
    reduceMotion = on;
  })
  .catch(() => {});

function useReveal(shown: boolean, duration: number, delay: number, easing = Easing.out(Easing.cubic)) {
  const value = useRef(new Animated.Value(0)).current;
  const played = useRef(false);
  useEffect(() => {
    if (!shown || played.current) return;
    played.current = true;
    if (reduceMotion) {
      value.setValue(1);
      return;
    }
    Animated.timing(value, { toValue: 1, duration, delay, easing, useNativeDriver: NATIVE }).start();
  }, [shown, value, duration, delay, easing]);
  return value;
}

/** A heading uncovered by a red bar sweeping from left to right. */
export function CurtainTitle({
  text,
  style,
  containerStyle,
  shown,
}: {
  text: string;
  style: StyleProp<TextStyle>;
  containerStyle?: StyleProp<ViewStyle>;
  shown: boolean;
}) {
  const progress = useReveal(shown, 900, 0, Easing.inOut(Easing.cubic));
  const [width, setWidth] = useState(0);
  // until the heading is measured, the bar waits far off to the left
  const w = width || 600;
  return (
    <View style={[styles.curtain, containerStyle]} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <Animated.Text
        style={[style, { opacity: progress.interpolate({ inputRange: [0, 0.49, 0.5, 1], outputRange: [0, 0, 1, 1] }) }]}
        accessibilityRole="header"
      >
        {text}
      </Animated.Text>
      <Animated.View
        pointerEvents="none"
        style={[styles.bar, { width: w, transform: [{ translateX: progress.interpolate({ inputRange: [0, 0.5, 1], outputRange: [-w, 0, w] }) }] }]}
      />
    </View>
  );
}

/**
 * Springs up into place once shown, tilted by `tilt` degrees - the
 * first-lesson tags on the teacher profile (design 2).
 */
export function PopIn({
  shown,
  delay = 0,
  tilt = 0,
  style,
  children,
}: {
  shown: boolean;
  delay?: number;
  tilt?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const value = useRef(new Animated.Value(0)).current;
  const played = useRef(false);
  useEffect(() => {
    if (!shown || played.current) return;
    played.current = true;
    if (reduceMotion) {
      value.setValue(1);
      return;
    }
    Animated.spring(value, { toValue: 1, delay, friction: 5, tension: 90, useNativeDriver: NATIVE }).start();
  }, [shown, value, delay]);
  return (
    <Animated.View
      style={[
        style,
        {
          opacity: value.interpolate({ inputRange: [0, 0.4, 1], outputRange: [0, 1, 1], extrapolate: 'clamp' }),
          transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [18, 0] }) }, { rotate: `${tilt}deg` }],
        },
      ]}
    >
      {children}
    </Animated.View>
  );
}

/** Content that rises from below (or slides in from the left) once shown. */
export function RiseIn({
  shown,
  delay = 0,
  from = 'bottom',
  style,
  children,
}: {
  shown: boolean;
  delay?: number;
  from?: 'bottom' | 'left';
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const progress = useReveal(shown, 550, delay);
  const offset = progress.interpolate({ inputRange: [0, 1], outputRange: [from === 'left' ? -28 : 16, 0] });
  return (
    <Animated.View
      style={[
        style,
        { opacity: progress, transform: [from === 'left' ? { translateX: offset } : { translateY: offset }] },
      ]}
    >
      {children}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  curtain: { alignSelf: 'flex-start', maxWidth: '100%', overflow: 'hidden' },
  bar: { position: 'absolute', top: 0, bottom: 0, left: 0, backgroundColor: colors.red },
});
