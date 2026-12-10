import Ionicons from '@expo/vector-icons/Ionicons';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, ActivityIndicator, Animated, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import Photo from './Photo';
import { formatSeconds, type PendingFile } from '../lib/chatMedia';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * Sending files in a chat (design 3): the paperclip opens three buttons
 * that spring up above it - Kamera, Galeri, Belge - and whatever is picked
 * waits as a small tile above the message box (✕ takes it off) until the
 * red button sends it all, with any text typed next to it.
 */

const NATIVE = Platform.OS !== 'web';
const INK = '#141416';

let reduceMotion = false;
AccessibilityInfo.isReduceMotionEnabled()
  .then((on) => {
    reduceMotion = on;
  })
  .catch(() => {});

export type AttachSource = 'camera' | 'library' | 'document';

export function AttachDial({ open, onPick }: { open: boolean; onPick: (source: AttachSource) => void }) {
  const t = useT();
  const items: { source: AttachSource; icon: keyof typeof Ionicons.glyphMap; label: string }[] = [
    { source: 'camera', icon: 'camera-outline', label: t("Kamera") },
    { source: 'library', icon: 'image-outline', label: t("Galeri") },
    { source: 'document', icon: 'document-text-outline', label: t("Belge") },
  ];
  const values = useRef(items.map(() => new Animated.Value(0))).current;

  useEffect(() => {
    // the one nearest the paperclip first on the way up, last on the way down
    const order = open ? [...values].reverse() : values;
    if (reduceMotion) {
      values.forEach((v) => v.setValue(open ? 1 : 0));
      return;
    }
    Animated.stagger(
      45,
      order.map((v) =>
        open
          ? Animated.spring(v, { toValue: 1, friction: 6, tension: 170, useNativeDriver: NATIVE })
          : Animated.timing(v, { toValue: 0, duration: 120, useNativeDriver: NATIVE })
      )
    ).start();
  }, [open, values]);

  return (
    <View style={styles.dial} pointerEvents={open ? 'box-none' : 'none'}>
      {items.map((item, i) => (
        <Animated.View
          key={item.source}
          style={{
            opacity: values[i].interpolate({ inputRange: [0, 0.4, 1], outputRange: [0, 1, 1], extrapolate: 'clamp' }),
            transform: [
              { translateY: values[i].interpolate({ inputRange: [0, 1], outputRange: [18 + (items.length - i) * 6, 0] }) },
              { scale: values[i].interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) },
            ],
          }}
        >
          <Pressable
            onPress={() => onPick(item.source)}
            style={({ pressed }) => [styles.dialBtn, pressed && { backgroundColor: colors.champagne }]}
            accessibilityRole="button"
          >
            <Ionicons name={item.icon} size={21} color={colors.red} />
            <Text style={styles.dialText}>{item.label}</Text>
          </Pressable>
        </Animated.View>
      ))}
    </View>
  );
}

export function AttachTray({
  files,
  busyKey,
  failedKeys,
  onRemove,
}: {
  files: PendingFile[];
  /** the one being sent right now */
  busyKey: string | null;
  failedKeys: string[];
  onRemove: (key: string) => void;
}) {
  if (!files.length) return null;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tray} keyboardShouldPersistTaps="handled">
      {files.map((f) => (
        <TrayChip key={f.key} file={f} busy={busyKey === f.key} failed={failedKeys.includes(f.key)} locked={!!busyKey} onRemove={() => onRemove(f.key)} />
      ))}
    </ScrollView>
  );
}

function TrayChip({ file, busy, failed, locked, onRemove }: { file: PendingFile; busy: boolean; failed: boolean; locked: boolean; onRemove: () => void }) {
  const t = useT();
  const pop = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;
  useEffect(() => {
    if (!reduceMotion) Animated.spring(pop, { toValue: 1, friction: 5, tension: 160, useNativeDriver: NATIVE }).start();
  }, [pop]);

  const kb = file.size ? (file.size >= 1024 * 1024 ? `${(file.size / 1024 / 1024).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(file.size / 1024))} KB`) : '';

  return (
    <Animated.View
      style={[
        styles.chipWrap,
        {
          opacity: pop.interpolate({ inputRange: [0, 0.4], outputRange: [0, 1], extrapolate: 'clamp' }),
          transform: [{ scale: pop.interpolate({ inputRange: [0, 1], outputRange: [0.6, 1] }) }],
        },
      ]}
    >
      {file.kind === 'image' ? (
        <Photo uri={file.uri} style={[styles.thumb, failed && styles.failed]} />
      ) : file.kind === 'video' ? (
        <View style={[styles.thumb, styles.videoThumb, failed && styles.failed]}>
          <Ionicons name="play" size={20} color="#ffffff" />
          {!!file.duration && <Text style={styles.videoLen}>{formatSeconds(file.duration)}</Text>}
        </View>
      ) : (
        <View style={[styles.doc, failed && styles.failed]}>
          <View style={styles.docIcon}>
            <Text style={styles.docIconText}>PDF</Text>
          </View>
          <View style={{ maxWidth: 128 }}>
            <Text style={styles.docName} numberOfLines={1}>
              {file.name}
            </Text>
            {!!kb && <Text style={styles.docSize}>{kb}</Text>}
          </View>
        </View>
      )}
      {busy && (
        <View style={styles.busy}>
          <ActivityIndicator color="#ffffff" />
        </View>
      )}
      {!locked && (
        <Pressable onPress={onRemove} style={styles.remove} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("Kaldır")}>
          <Ionicons name="close" size={13} color="#ffffff" />
        </Pressable>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  // at the bottom of a layer that reaches down to the message box
  dial: { position: 'absolute', left: 14, bottom: 10, gap: 10, alignItems: 'flex-start', zIndex: 5 },
  dialBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 46,
    paddingLeft: 14,
    paddingRight: 18,
    borderRadius: 10,
    backgroundColor: '#ffffff',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
  dialText: { fontFamily: fonts.bodySemibold, fontSize: 15, color: INK },
  tray: { gap: 10, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 2 },
  chipWrap: { paddingTop: 6, paddingRight: 6 },
  thumb: { width: 64, height: 64, borderRadius: 6, backgroundColor: colors.panel2 },
  videoThumb: { backgroundColor: '#1c1c1f', alignItems: 'center', justifyContent: 'center' },
  videoLen: { position: 'absolute', left: 6, bottom: 5, fontFamily: fonts.bodySemibold, fontSize: 10.5, color: '#ffffff' },
  doc: { height: 64, borderRadius: 6, backgroundColor: colors.champagne, flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 10, paddingRight: 14 },
  docIcon: { width: 30, height: 36, borderRadius: 4, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 4 },
  docIconText: { fontFamily: fonts.tight, fontSize: 9, color: '#ffffff' },
  docName: { fontFamily: fonts.bodySemibold, fontSize: 13.5, color: INK },
  docSize: { fontFamily: fonts.body, fontSize: 11.5, color: colors.faint, marginTop: 1 },
  failed: { borderWidth: 2, borderColor: colors.error },
  busy: { position: 'absolute', top: 6, left: 0, right: 6, bottom: 0, borderRadius: 6, backgroundColor: 'rgba(20,20,22,0.45)', alignItems: 'center', justifyContent: 'center' },
  remove: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: INK,
    borderWidth: 2,
    borderColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
