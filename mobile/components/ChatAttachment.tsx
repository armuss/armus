import Ionicons from '@expo/vector-icons/Ionicons';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useState } from 'react';
import { Image, Linking, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { fileNameFromUrl } from '../lib/chatMedia';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';

/**
 * A photo, video or PDF in a chat bubble. A photo opens full screen, a
 * video plays full screen, a PDF opens in the browser (which shows it).
 */

const INK = '#141416';

export function PhotoAttachment({ url }: { url: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable onPress={() => setOpen(true)} accessibilityRole="imagebutton" accessibilityLabel={t("Fotoğrafı büyüt")}>
        <Image source={{ uri: url }} style={styles.photo} resizeMode="cover" />
      </Pressable>
      {open && (
        <Viewer onClose={() => setOpen(false)}>
          <Image source={{ uri: url }} style={styles.full} resizeMode="contain" />
        </Viewer>
      )}
    </>
  );
}

export function VideoAttachment({ url }: { url: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable onPress={() => setOpen(true)} style={styles.video} accessibilityRole="button" accessibilityLabel={t("Videoyu oynat")}>
        <View style={styles.videoPlay}>
          <Ionicons name="play" size={24} color="#ffffff" style={{ marginLeft: 3 }} />
        </View>
        <Text style={styles.videoLabel}>{t("Video")}</Text>
      </Pressable>
      {open && (
        <Viewer onClose={() => setOpen(false)}>
          <VideoPlayer url={url} />
        </Viewer>
      )}
    </>
  );
}

function VideoPlayer({ url }: { url: string }) {
  const player = useVideoPlayer(url, (p) => p.play());
  return <VideoView player={player} style={styles.full} nativeControls contentFit="contain" />;
}

export function FileAttachment({ url, mine }: { url: string; mine: boolean }) {
  const t = useT();
  return (
    <Pressable
      onPress={() => Linking.openURL(url).catch(() => {})}
      style={({ pressed }) => [styles.file, pressed && { opacity: 0.8 }]}
      accessibilityRole="link"
      accessibilityLabel={`${fileNameFromUrl(url)}, ${t("PDF belgesi")}`}
    >
      <View style={[styles.fileIcon, mine && styles.fileIconMine]}>
        <Text style={[styles.fileIconText, mine && { color: colors.red }]}>PDF</Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[styles.fileName, mine && { color: '#ffffff' }]} numberOfLines={2}>
          {fileNameFromUrl(url)}
        </Text>
        <Text style={[styles.fileMeta, mine && { color: 'rgba(255,255,255,0.75)' }]}>{t("PDF belgesi · aç")}</Text>
      </View>
    </Pressable>
  );
}

// full screen on black, with a close button
function Viewer({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const t = useT();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <View style={styles.viewer}>
        {children}
        <Pressable
          onPress={onClose}
          style={[styles.close, { top: insets.top + 8 }]}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t("Kapat")}
        >
          <Ionicons name="close" size={26} color="#ffffff" />
        </Pressable>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  photo: { width: 220, height: 220, borderRadius: 8, backgroundColor: colors.panel2 },
  video: { width: 220, height: 150, borderRadius: 8, backgroundColor: '#1c1c1f', alignItems: 'center', justifyContent: 'center' },
  videoPlay: { width: 52, height: 52, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center' },
  videoLabel: { position: 'absolute', left: 10, bottom: 10, paddingHorizontal: 8, paddingVertical: 2, borderRadius: 8, backgroundColor: 'rgba(255,255,255,0.16)', color: '#ffffff', fontFamily: fonts.bodySemibold, fontSize: 12, overflow: 'hidden' },
  file: { width: 236, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 2 },
  fileIcon: { width: 44, height: 52, borderRadius: 4, backgroundColor: colors.red, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 7 },
  fileIconMine: { backgroundColor: '#ffffff' },
  fileIconText: { fontFamily: fonts.tight, fontSize: 11, color: '#ffffff' },
  fileName: { fontFamily: fonts.bodySemibold, fontSize: 14.5, lineHeight: 19, color: INK },
  fileMeta: { fontFamily: fonts.body, fontSize: 12.5, color: colors.faint, marginTop: 2 },
  viewer: { flex: 1, backgroundColor: '#000000', alignItems: 'center', justifyContent: 'center' },
  full: { width: '100%', height: '100%' },
  close: { position: 'absolute', left: 14, width: 44, height: 44, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.14)', alignItems: 'center', justifyContent: 'center' },
});
