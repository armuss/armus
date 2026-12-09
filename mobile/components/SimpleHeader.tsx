import Ionicons from '@expo/vector-icons/Ionicons';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, fonts } from '../lib/theme';
import { useT } from '../lib/i18n';

/** Back button and a centred title on the white header, for the small pages opened from Profil. */
export default function SimpleHeader({ title, sub }: { title: string; sub?: string }) {
  const t = useT();
  return (
    <View style={styles.head}>
      {/* opened straight from a link there is nothing to go back to - go home instead of a dead button */}
      <Pressable
        onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)'))}
        style={styles.roundBtn}
        accessibilityRole="button"
        accessibilityLabel={t("Geri")}
      >
        <Ionicons name="chevron-back" size={20} color={colors.ink} />
      </Pressable>
      <View style={styles.text}>
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        {!!sub && <Text style={styles.sub}>{sub}</Text>}
      </View>
      <View style={{ width: 40 }} />
    </View>
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingTop: 6, paddingBottom: 12 },
  text: { flex: 1, alignItems: 'center' },
  title: { fontFamily: fonts.bodyExtraBold, fontSize: 16, color: colors.ink },
  sub: { fontFamily: fonts.bodyMedium, fontSize: 12, color: colors.muted, marginTop: 1 },
  roundBtn: {
    width: 40,
    height: 40,
    borderRadius: 10,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
