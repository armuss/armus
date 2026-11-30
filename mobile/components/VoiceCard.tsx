import { Ionicons } from '@expo/vector-icons';
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { formatSeconds, voiceBars } from '../lib/chatMedia';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * A voice message in a chat bubble (design 3, "kart"): a square play
 * button, "Sesli mesaj" and its length, and a waveform under them that
 * fills as it plays - tap the waveform to jump. The bars are a stable
 * pattern from the message id, as on the website (mesajlar.html), not the
 * real sound. One voice message plays at a time.
 */

const BARS = 34;
const INK = '#141416';

// whichever card is playing, so starting another one pauses it
let pauseActive: (() => void) | null = null;

export default function VoiceCard({ id, url, mine }: { id: string; url: string; mine: boolean }) {
  const t = useT();
  const player = useAudioPlayer(url, { updateInterval: 100 });
  const status = useAudioPlayerStatus(player);
  const bars = useMemo(() => voiceBars(id, BARS), [id]);
  const [failed, setFailed] = useState(false);
  const [waveWidth, setWaveWidth] = useState(0);
  const loadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pauseThis = useRef(() => player.pause()).current;

  const duration = status.duration > 0 && Number.isFinite(status.duration) ? status.duration : 0;
  const progress = duration > 0 ? Math.min(1, status.currentTime / duration) : 0;
  const playing = status.playing;

  // back to the start once it has played through
  useEffect(() => {
    if (!status.didJustFinish) return;
    player.pause();
    player.seekTo(0).catch(() => {});
  }, [status.didJustFinish, player]);

  useEffect(
    () => () => {
      if (loadTimer.current) clearTimeout(loadTimer.current);
      if (pauseActive === pauseThis) pauseActive = null;
    },
    [pauseThis]
  );

  async function toggle() {
    if (playing) {
      player.pause();
      return;
    }
    if (pauseActive && pauseActive !== pauseThis) pauseActive();
    pauseActive = pauseThis;
    // plays with the iPhone's silent switch on, through the speaker
    await setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false }).catch(() => {});
    if (duration > 0 && status.currentTime >= duration - 0.1) await player.seekTo(0).catch(() => {});
    player.play();
    // a file this phone can't play never loads (a .webm recorded in Chrome,
    // on an iPhone): offer the browser instead of a button that does nothing
    if (!player.isLoaded) {
      if (loadTimer.current) clearTimeout(loadTimer.current);
      loadTimer.current = setTimeout(() => {
        if (!player.isLoaded) setFailed(true);
      }, 6000);
    }
  }

  function seek(x: number) {
    if (!duration || !waveWidth) return;
    player.seekTo(Math.max(0, Math.min(1, x / waveWidth)) * duration).catch(() => {});
  }

  const shown = playing || status.currentTime > 0.05 ? status.currentTime : duration;
  const lit = Math.round(progress * BARS);

  return (
    <View style={styles.card}>
      <View style={styles.top}>
        <Pressable
          onPress={toggle}
          style={({ pressed }) => [styles.play, mine && styles.playMine, pressed && styles.playPressed]}
          accessibilityRole="button"
          accessibilityLabel={playing ? t("Duraklat") : t("Sesli mesajı oynat")}
        >
          <Ionicons name={playing ? 'pause' : 'play'} size={20} color={mine ? '#ffffff' : colors.red} style={playing ? undefined : styles.playIcon} />
        </Pressable>
        <View style={styles.text}>
          <Text style={[styles.title, mine && styles.onRed]}>{t("Sesli mesaj")}</Text>
          <Text style={[styles.length, mine && styles.lengthMine]}>{formatSeconds(shown)}</Text>
        </View>
      </View>
      <Pressable
        onPress={(e) => seek(e.nativeEvent.locationX)}
        onLayout={(e) => setWaveWidth(e.nativeEvent.layout.width)}
        style={styles.wave}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {bars.map((h, i) => (
          <View
            key={i}
            style={[
              styles.bar,
              { height: 4 + h * 16 },
              { backgroundColor: i < lit ? (mine ? '#ffffff' : INK) : mine ? 'rgba(255,255,255,0.4)' : '#c7c7cc' },
            ]}
          />
        ))}
      </Pressable>
      {failed && (
        <Pressable onPress={() => Linking.openURL(url).catch(() => {})} hitSlop={6} accessibilityRole="link">
          <Text style={[styles.failed, mine && styles.lengthMine]}>
            {t("Bu ses kaydı bu cihazda çalınamıyor.")} <Text style={[styles.failedLink, mine && styles.onRed]}>{t("Tarayıcıda aç")}</Text>
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { width: 236, gap: 8, paddingTop: 2 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  play: { width: 44, height: 44, borderRadius: 14, backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center' },
  playMine: { backgroundColor: 'rgba(255,255,255,0.18)' },
  playPressed: { transform: [{ scale: 0.94 }] },
  playIcon: { marginLeft: 3 },
  text: { flex: 1 },
  title: { fontFamily: fonts.tightBold, fontSize: 15, color: INK },
  onRed: { color: '#ffffff' },
  length: { fontFamily: fonts.body, fontSize: 13, color: colors.faint, marginTop: 1, fontVariant: ['tabular-nums'] },
  lengthMine: { color: 'rgba(255,255,255,0.75)' },
  wave: { flexDirection: 'row', alignItems: 'center', gap: 2, height: 24 },
  bar: { width: 2.5, borderRadius: 2 },
  failed: { fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: colors.muted },
  failedLink: { fontFamily: fonts.bodyBold, color: colors.red, textDecorationLine: 'underline' },
});
