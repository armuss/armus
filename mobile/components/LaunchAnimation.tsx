import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Platform, StyleSheet, View, useWindowDimensions } from 'react-native';

import { useAuth } from '../lib/auth';

/**
 * The launch animation (design L4), played once when the app opens, on top
 * of the first screen:
 *
 *   1. the still launch screen: white, with a small red dot in the middle
 *      (assets/splash-icon.png - this layer draws the very same dot, so the
 *      hand-over from the native launch screen can't be seen)
 *   2. the dot opens into a red circle until the whole screen is red
 *   3. the hand-written ARMUS wordmark comes up on the red, in white
 *   4. the whole layer fades away and the app shows
 *
 * Only transforms and opacity move, so it runs on the native driver and
 * stays smooth while the first screen is still loading.
 */

// The still launch image is this many points wide - the same numbers as
// "imageWidth" for expo-splash-screen in app.json. They have to match, or
// the dot jumps when this layer takes over.
const CANVAS = Platform.OS === 'ios' ? 280 : 200;
// the red dot's diameter on that 1024-wide launch image
const DOT = (56 / 1024) * CANVAS;
const RED = '#8c1c24';
const NATIVE = Platform.OS !== 'web';

const wordmark = require('../assets/launch-wordmark.png');
const WORDMARK_RATIO = 240 / 780;

export default function LaunchAnimation() {
  const { loading } = useAuth();
  const windowSize = useWindowDimensions();
  // this layer's own measured size - on some Android phones the window
  // size leaves out a system bar that the layer itself covers, which would
  // put the dot a few points off the still launch screen's
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const width = box?.width ?? windowSize.width;
  const height = box?.height ?? windowSize.height;
  const [artReady, setArtReady] = useState(false);
  const artReadyNow = useRef(false);
  const [done, setDone] = useState(false);
  const started = useRef(false);
  const reduceMotion = useRef(false);

  const grow = useRef(new Animated.Value(0)).current;
  const word = useRef(new Animated.Value(0)).current;
  const sheet = useRef(new Animated.Value(1)).current;

  // the circle is drawn at its full size (enough to cover the screen from
  // its middle) and starts scaled down to the launch screen's dot - a
  // small circle blown up would come out blurred at the edge
  const full = Math.ceil(Math.hypot(width, height) * 1.04);
  const scale = grow.interpolate({ inputRange: [0, 1], outputRange: [DOT / full, 1] });
  const wordWidth = Math.min(width * 0.56, 260);

  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        reduceMotion.current = on;
      })
      .catch(() => {});
  }, []);

  function begin(play: boolean) {
    if (started.current) return;
    started.current = true;
    SplashScreen.hideAsync().catch(() => {});

    if (!play) {
      setDone(true);
      return;
    }

    // "reduce motion" is on: no circle, the launch screen just fades away
    if (reduceMotion.current) {
      Animated.timing(sheet, { toValue: 0, duration: 260, delay: 200, useNativeDriver: NATIVE }).start(() => setDone(true));
      return;
    }

    Animated.parallel([
      Animated.timing(grow, { toValue: 1, delay: 120, duration: 820, easing: Easing.inOut(Easing.cubic), useNativeDriver: NATIVE }),
      Animated.timing(word, { toValue: 1, delay: 760, duration: 420, easing: Easing.out(Easing.cubic), useNativeDriver: NATIVE }),
      Animated.timing(sheet, { toValue: 0, delay: 1700, duration: 360, easing: Easing.inOut(Easing.cubic), useNativeDriver: NATIVE }),
    ]).start(() => setDone(true));
  }

  // start once the first screen can be drawn for real (sign-in state known)
  // and this layer is laid out with its wordmark loaded - until then the
  // native launch screen stays up over it
  useEffect(() => {
    if (!loading && artReady && box) begin(true);
  });

  // a slow connection can't hold the launch screen: after a few seconds
  // it lets go, with the animation if the artwork is ready
  useEffect(() => {
    const timer = setTimeout(() => begin(artReadyNow.current), 5000);
    return () => clearTimeout(timer);
  }, []);

  if (done) return null;

  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, styles.white, { opacity: sheet }]}
      onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Animated.View
        style={[
          styles.circle,
          {
            left: width / 2 - full / 2,
            top: height / 2 - full / 2,
            width: full,
            height: full,
            borderRadius: full / 2,
            transform: [{ scale }],
          },
        ]}
      />
      <View style={styles.center} pointerEvents="none">
        <Animated.Image
          source={wordmark}
          fadeDuration={0}
          onLoad={() => {
            artReadyNow.current = true;
            setArtReady(true);
          }}
          resizeMode="contain"
          style={{
            width: wordWidth,
            height: wordWidth * WORDMARK_RATIO,
            tintColor: '#ffffff',
            opacity: word,
            transform: [{ scale: word.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }],
          }}
        />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  white: { backgroundColor: '#ffffff' },
  circle: { position: 'absolute', backgroundColor: RED },
  center: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
});
