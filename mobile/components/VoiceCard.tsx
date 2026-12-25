import Ionicons from '@expo/vector-icons/Ionicons';
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { formatSeconds, voiceBars } from '../lib/chatMedia';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * A voice message in a chat bubble (design 3, "kart"): a square play
 * button, "Sesli mesaj" and its length, and a waveform under them that
 * fills as it plays - tap the waveform to jump. The bars are a stable
 * pattern from the message id, as on the website (mesajlar.html), not the
 * real sound. One voice message plays at a time.
 *
 * The player is made on the first tap, not when the card appears: a chat
 * with many voice messages used to load one player per message straight
 * away (heavy on a slower Android phone). The length shows once it's
 * loaded, as on the website.
 */

const BARS = 34;
const INK = '#141416';

// whichever card is playing, so starting another one pauses it
let pauseActive: (() => void) | null = null;

/** stops the voice message that's playing, if any */
export function pauseVoice() {
  pauseActive?.();
}

type Status = { playing: boolean; currentTime: number; duration: number };

export default function VoiceCard({ id, url, mine }: { id: string; url: string; mine: boolean }) {
  const t = useT();
  const playerRef = useRef<AudioPlayer | null>(null);
  const [status, setStatus] = useState<Status>({ playing: false, currentTime: 0, duration: 0 });
  const bars = useMemo(() => voiceBars(id, BARS), [id]);
  const [failed, setFailed] = useState(false);
  const [waveWidth, setWaveWidth] = useState(0);
  const loadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pauseThis = useRef(() => playerRef.current?.pause()).current;
  // the bubble is 78% of the list (16pt sides) less its own 14pt padding:
  // a fixed 236 ran 9pt past it on a 320pt phone
  const { width: screenW } = useWindowDimensions();
  const cardW = Math.min(236, Math.floor((screenW - 32) * 0.78 - 30));

  const duration = status.duration > 0 && Number.isFinite(status.duration) ? status.duration : 0;
  const progress = duration > 0 ? Math.min(1, status.currentTime / duration) : 0;
  const playing = status.playing;

  // made once, on the first tap
  function player(): AudioPlayer {
    if (playerRef.current) return playerRef.current;
    const p = createAudioPlayer(url, { updateInterval: 100 });
    p.addListener('playbackStatusUpdate', (s) => {
      setStatus({ playing: !!s.playing, currentTime: s.currentTime || 0, duration: s.duration || 0 });
      // back to the start once it has played through
      if (s.didJustFinish) {
        p.pause();
        p.seekTo(0).catch(() => {});
      }
    });
    playerRef.current = p;
    return p;
  }

  useEffect(
    () => () => {
      if (loadTimer.current) clearTimeout(loadTimer.current);
      if (pauseActive === pauseThis) pauseActive = null;
      playerRef.current?.remove();
      playerRef.current = null;
    },
    [pauseThis]
  );

  async function toggle() {
    const p = player();
    if (playing) {
      p.pause();
      return;
    }
    if (pauseActive && pauseActive !== pauseThis) pauseActive();
    pauseActive = pauseThis;
    // plays with the iPhone's silent switch on, through the speaker
    await setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false }).catch(() => {});
    if (duration > 0 && status.currentTime >= duration - 0.1) await p.seekTo(0).catch(() => {});
    p.play();
    // a file this phone can't play never loads (a .webm recorded in Chrome,
    // on an iPhone): offer the browser instead of a button that does nothing
    if (!p.isLoaded) {
      if (loadTimer.current) clearTimeout(loadTimer.current);
      loadTimer.current = setTimeout(() => {
        if (!p.isLoaded) setFailed(true);
      }, 6000);
    }
  }

  function seek(x: number) {
    if (!duration || !waveWidth || !playerRef.current) return;
    playerRef.current.seekTo(Math.max(0, Math.min(1, x / waveWidth)) * duration).catch(() => {});
  }

  const shown = playing || status.currentTime > 0.05 ? status.currentTime : duration;
  const lit = Math.round(progress * BARS);

  return (
    <View style={[styles.card, { width: cardW }]}>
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
  play: { width: 44, height: 44, borderRadius: 6, backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center' },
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
