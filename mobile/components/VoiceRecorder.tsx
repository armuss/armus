import Ionicons from '@expo/vector-icons/Ionicons';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioRecorder,
  useAudioRecorderState,
  type RecordingOptions,
} from 'expo-audio';
import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Easing,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { MAX_VOICE_SECONDS, formatSeconds } from '../lib/chatMedia';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * Recording a voice message (design 3, "panel and preview"): a panel rises
 * from the bottom with a big timer and the live sound level running in
 * from the right. "Durdur" stops it for a listen before sending; "Sil"
 * throws it away; "Gönder" sends it (stopping first if it's still
 * recording). Two minutes at most, as on the website.
 */

const NATIVE = Platform.OS !== 'web';
const INK = '#141416';
const LIVE_BARS = 44;

// AAC in an .m4a (plays on iPhones, Android and every browser), mono and
// light - a two-minute message stays under a megabyte
const RECORDING: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  numberOfChannels: 1,
  bitRate: 64000,
  isMeteringEnabled: true,
};

type Phase = 'starting' | 'denied' | 'short' | 'recording' | 'preview' | 'sending';

export default function VoiceRecorder({
  onClose,
  onSend,
}: {
  onClose: () => void;
  /** uploads and sends the file; false when it couldn't */
  onSend: (uri: string, seconds: number) => Promise<boolean>;
}) {
  const t = useT();
  const insets = useSafeAreaInsets();
  const recorder = useAudioRecorder(RECORDING);
  const state = useAudioRecorderState(recorder, 100);
  const player = useAudioPlayer(null, { updateInterval: 80 });
  const playback = useAudioPlayerStatus(player);

  const [phase, setPhase] = useState<Phase>('starting');
  const [levels, setLevels] = useState<number[]>([]);
  const [error, setError] = useState('');
  const recorded = useRef<{ uri: string; seconds: number } | null>(null);
  const leaving = useRef(false);
  const stopping = useRef(false);

  const reduce = useRef(false);
  const rise = useRef(new Animated.Value(0)).current;
  const pulse = useRef(new Animated.Value(1)).current;
  const pop = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        reduce.current = on;
      })
      .catch(() => {});
    Animated.spring(rise, { toValue: 1, friction: 9, tension: 70, useNativeDriver: NATIVE }).start();
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.25, duration: 500, easing: Easing.inOut(Easing.quad), useNativeDriver: NATIVE }),
        Animated.timing(pulse, { toValue: 1, duration: 500, easing: Easing.inOut(Easing.quad), useNativeDriver: NATIVE }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [rise, pulse]);

  // ask for the microphone, then start straight away
  useEffect(() => {
    let alive = true;
    (async () => {
      const permission = await requestRecordingPermissionsAsync();
      if (!alive) return;
      if (!permission.granted) {
        setPhase('denied');
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      if (!alive) return;
      recorder.record();
      setPhase('recording');
    })().catch(() => {
      if (!alive) return;
      setError(t("Kayıt başlatılamadı."));
      setPhase('denied');
    });
    return () => {
      alive = false;
      if (recorder.isRecording) recorder.stop().catch(() => {});
      // the speaker again for whatever plays next (recording mode uses the earpiece on an iPhone)
      setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // the live level, one bar per reading, running in from the right
  useEffect(() => {
    if (phase !== 'recording') return;
    const db = state.metering;
    const level = typeof db === 'number' && Number.isFinite(db) ? Math.max(0.08, Math.min(1, (db + 55) / 50)) : 0.2 + Math.random() * 0.5;
    setLevels((prev) => [...prev.slice(-(LIVE_BARS * 4 - 1)), level]);
    if (state.durationMillis >= MAX_VOICE_SECONDS * 1000) stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.durationMillis]);

  // back to the start once the preview has played through
  useEffect(() => {
    if (!playback.didJustFinish) return;
    player.pause();
    player.seekTo(0).catch(() => {});
  }, [playback.didJustFinish, player]);

  function bump() {
    if (reduce.current) return;
    pop.setValue(0.82);
    Animated.spring(pop, { toValue: 1, friction: 4, tension: 160, useNativeDriver: NATIVE }).start();
  }

  // stops the recording; what was recorded, or null when it was too short
  async function stop(): Promise<{ uri: string; seconds: number } | null> {
    if (recorded.current) return recorded.current;
    if (stopping.current) return null;
    stopping.current = true;
    const seconds = (state.durationMillis || recorder.currentTime * 1000 || 0) / 1000;
    try {
      await recorder.stop();
    } catch {
      // already stopped
    }
    await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => {});
    const uri = recorder.uri;
    if (!uri || seconds < 1) {
      // it closed at once with the message on screen for a blink, and
      // looked sent
      setError(t("Kayıt çok kısaydı, tekrar dene."));
      setPhase('short');
      return null;
    }
    recorded.current = { uri, seconds };
    player.replace({ uri });
    setPhase('preview');
    bump();
    return recorded.current;
  }

  function togglePreview() {
    if (playback.playing) player.pause();
    else player.play();
  }

  async function send() {
    if (phase === 'sending' || phase === 'starting') return;
    player.pause();
    const take = await stop();
    if (!take) return;
    setPhase('sending');
    setError('');
    const ok = await onSend(take.uri, take.seconds);
    if (ok) leave();
    else {
      setError(t("Sesli mesaj gönderilemedi. Tekrar dene."));
      setPhase('preview');
    }
  }

  async function discard() {
    // Android's back button: the message is already on its way
    if (phase === 'sending') return;
    player.pause();
    if (recorder.isRecording) {
      try {
        await recorder.stop();
      } catch {
        // already stopped
      }
    }
    leave();
  }

  // slides down, then goes
  function leave() {
    if (leaving.current) return;
    leaving.current = true;
    if (reduce.current) {
      onClose();
      return;
    }
    Animated.timing(rise, { toValue: 0, duration: 220, easing: Easing.in(Easing.cubic), useNativeDriver: NATIVE }).start(() => onClose());
  }

  const recording = phase === 'recording' || phase === 'starting';
  const seconds = recording
    ? state.durationMillis / 1000
    : playback.playing || playback.currentTime > 0.05
      ? playback.currentTime
      : recorded.current?.seconds ?? 0;

  // the preview shows the whole recording squeezed into the strip, lit as it plays
  const strip = recording ? levels.slice(-LIVE_BARS) : squeeze(levels, LIVE_BARS);
  const playedTo = !recording && playback.duration > 0 ? Math.round((playback.currentTime / playback.duration) * strip.length) : -1;

  const label =
    phase === 'short'
      ? t("Sesli mesaj")
      : phase === 'denied'
      ? t("Sesli mesaj için mikrofon izni gerekiyor.")
      : phase === 'preview'
        ? t("Önizleme")
        : phase === 'sending'
          ? t("Gönderiliyor…")
          : t("Kaydediliyor");

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={discard}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.dim, { opacity: rise }]} />
      <Animated.View
        style={[
          styles.panel,
          { paddingBottom: Math.max(insets.bottom, 16) + 18 },
          { transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [480, 0] }) }] },
        ]}
      >
        <View style={styles.status}>
          {recording && <Animated.View style={[styles.dot, { opacity: pulse }]} />}
          <Text style={styles.statusText}>{label}</Text>
        </View>

        {phase === 'denied' || phase === 'short' ? (
          <View style={styles.denied}>
            {!!error && <Text style={styles.error}>{error}</Text>}
            {phase === 'denied' && (
              <Pressable onPress={() => Linking.openSettings().catch(() => {})} style={styles.settingsBtn} accessibilityRole="button">
                <Text style={styles.settingsText}>{t("Ayarları aç")}</Text>
              </Pressable>
            )}
            <Pressable onPress={leave} style={styles.closeBtn} accessibilityRole="button">
              <Text style={styles.closeText}>{t("Kapat")}</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Text style={styles.time} accessibilityLiveRegion="polite">
              {formatSeconds(seconds)}
            </Text>
            <Text style={styles.max}>{t("En fazla {0}", formatSeconds(MAX_VOICE_SECONDS))}</Text>

            <View style={styles.live}>
              {strip.map((level, i) => (
                <View
                  key={recording ? levels.length - strip.length + i : i}
                  style={[
                    styles.liveBar,
                    { height: 6 + level * 34 },
                    !recording && { backgroundColor: i < playedTo ? colors.red : '#cfc8c1' },
                  ]}
                />
              ))}
              {recording && <View style={styles.head} />}
            </View>

            {!!error && <Text style={[styles.error, { textAlign: 'center', marginBottom: 12 }]}>{error}</Text>}

            <View style={styles.controls}>
              <View style={styles.ctl}>
                <Pressable
                  onPress={discard}
                  disabled={phase === 'sending'}
                  style={({ pressed }) => [styles.side, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityLabel={t("Sil")}
                >
                  <Ionicons name="trash-outline" size={22} color={INK} />
                </Pressable>
                <Text style={styles.ctlText}>{t("Sil")}</Text>
              </View>
              <View style={styles.ctl}>
                <Animated.View style={{ transform: [{ scale: pop }] }}>
                  <Pressable
                    onPress={recording ? () => stop() : togglePreview}
                    disabled={phase === 'starting' || phase === 'sending'}
                    style={({ pressed }) => [styles.main, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel={recording ? t("Durdur") : playback.playing ? t("Duraklat") : t("Dinle")}
                  >
                    {recording ? (
                      <View style={styles.stopIcon} />
                    ) : (
                      <Ionicons name={playback.playing ? 'pause' : 'play'} size={30} color="#ffffff" style={playback.playing ? undefined : { marginLeft: 4 }} />
                    )}
                  </Pressable>
                </Animated.View>
                <Text style={styles.ctlText}>{recording ? t("Durdur") : playback.playing ? t("Duraklat") : t("Dinle")}</Text>
              </View>
              <View style={styles.ctl}>
                <Pressable
                  onPress={send}
                  disabled={phase === 'starting' || phase === 'sending'}
                  style={({ pressed }) => [styles.side, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityLabel={t("Gönder")}
                >
                  {phase === 'sending' ? <ActivityIndicator color={colors.red} /> : <Ionicons name="send" size={21} color={colors.red} style={{ marginLeft: 3 }} />}
                </Pressable>
                <Text style={styles.ctlText}>{t("Gönder")}</Text>
              </View>
            </View>
          </>
        )}
      </Animated.View>
    </Modal>
  );
}

// the whole recording as `count` bars (the loudest reading in each slice)
function squeeze(levels: number[], count: number) {
  if (!levels.length) return Array.from({ length: count }, () => 0.15);
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * levels.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / count));
    return Math.max(...levels.slice(from, to));
  });
}

const styles = StyleSheet.create({
  dim: { backgroundColor: 'rgba(20,20,22,0.4)' },
  panel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#ffffff',
    borderTopLeftRadius: 10,
    borderTopRightRadius: 10,
    paddingTop: 18,
    paddingHorizontal: 20,
  },
  status: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: '#e0393e' },
  statusText: { fontFamily: fonts.bodySemibold, fontSize: 13.5, color: colors.champagneText, textAlign: 'center' },
  time: { marginTop: 6, textAlign: 'center', fontFamily: fonts.tight, fontSize: 52, lineHeight: 58, letterSpacing: -1.6, color: INK, fontVariant: ['tabular-nums'] },
  max: { textAlign: 'center', fontFamily: fonts.body, fontSize: 12.5, color: colors.faint, marginTop: 2 },
  live: {
    marginTop: 18,
    marginBottom: 20,
    height: 60,
    borderRadius: 8,
    backgroundColor: colors.champagne,
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 3,
    paddingHorizontal: 12,
  },
  liveBar: { width: 3, borderRadius: 2, backgroundColor: colors.red },
  head: { position: 'absolute', right: 12, top: 10, bottom: 10, width: 2, borderRadius: 1, backgroundColor: colors.red, opacity: 0.5 },
  controls: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'center', gap: 26 },
  ctl: { alignItems: 'center', gap: 6, minWidth: 72 },
  ctlText: { fontFamily: fonts.bodySemibold, fontSize: 12.5, color: colors.champagneText },
  side: { width: 56, height: 56, borderRadius: 10, backgroundColor: colors.champagne, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  main: { width: 72, height: 72, borderRadius: 10, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'center' },
  stopIcon: { width: 22, height: 22, borderRadius: 4, backgroundColor: '#ffffff' },
  pressed: { transform: [{ scale: 0.94 }] },
  denied: { alignItems: 'center', gap: 12, paddingTop: 16 },
  error: { fontFamily: fonts.bodyMedium, fontSize: 13, color: colors.error, lineHeight: 18 },
  settingsBtn: { height: 50, alignSelf: 'stretch', borderRadius: 6, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'center' },
  settingsText: { fontFamily: fonts.tightSemibold, fontSize: 16.5, color: '#ffffff' },
  closeBtn: { height: 44, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center' },
  closeText: { fontFamily: fonts.bodySemibold, fontSize: 15, color: colors.muted },
});
