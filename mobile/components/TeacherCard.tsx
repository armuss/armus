import Ionicons from '@expo/vector-icons/Ionicons';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import Photo from './Photo';
import { teacherCountry } from '../lib/countries';
import { shortDisplayName } from '../lib/displayName';
import { parseLanguages } from '../lib/languages';
import { colors, fonts } from '../lib/theme';
import type { Teacher } from '../lib/teachers-data';
import { tr, useLang, useT } from '../lib/i18n';

type Props = {
  teacher: Teacher;
  /** worked out by the list on every redraw: in here the answer was kept with the teacher and never went out */
  online?: boolean;
  onPress?: () => void;
  isFavorite?: boolean;
  onToggleFavorite?: () => void;
  /** a trial with this teacher already taken: the button books a lesson */
  trialTaken?: boolean;
  onBook?: () => void;
  /** absent for a teacher who can't be messaged (the demo teachers) */
  onMessage?: () => void;
  messaging?: boolean;
};

const INK = '#141416';
// fixed-height chips, tiles and buttons: the phone's largest text setting
// (common on Samsung / Xiaomi) grows the words only this far, not out of them
const FONT_CAP = 1.3;
const STAR = '#f5a524';
// what a registered teacher's profile says when they wrote no bio (lib/teachers.ts)
const NO_BIO = 'Bu öğretmen henüz bir tanıtım yazısı eklemedi.';

/**
 * A teacher in the Keşfet list (design 1, "ردیفی"): the photo beside the
 * name, flag and title, the rating and the 50-minute price side by side,
 * then students and lessons, the languages they speak, the start of their
 * bio, and a trial (or lesson) and message button. Only what the teacher's
 * profile really has - a new teacher shows "Yeni" and no zeros.
 */
export default function TeacherCard({ teacher, online, onPress, isFavorite, onToggleFavorite, trialTaken, onBook, onMessage, messaging }: Props) {
  const t = useT();
  const { lang } = useLang();
  const country = teacherCountry(teacher.country, lang);
  const lessons = Number(String(teacher.completedLessons ?? '').replace(/[^\d]/g, '')) || 0;
  const students = Number(teacher.students) || 0;
  const num = (n: number) => n.toLocaleString(lang === 'en' ? 'en-US' : 'tr-TR');
  const langs = parseLanguages(teacher.languages)
    .map((l) => `${t(l.name)}${l.level ? ` (${l.native ? t('Ana dil') : l.level})` : ''}`)
    .join(', ');
  const bio = (teacher.about?.[0] || '').trim();
  const showBio = !!bio && bio !== NO_BIO && bio !== tr(NO_BIO);

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      accessibilityRole="button"
      accessibilityLabel={`${shortDisplayName(teacher.name)}, ${t(teacher.role)}`}
    >
      <View style={styles.top}>
        <View style={styles.photo}>
          <TeacherPhoto teacher={teacher} style={StyleSheet.absoluteFill} initialsSize={26} />
          {/* teachers.html's online dot: green with a check, not colour alone */}
          {online && (
            <View style={styles.online} accessible accessibilityRole="image" accessibilityLabel={t('Öğretmen şu an çevrimiçi')}>
              <Ionicons name="checkmark" size={9} color="#fff" />
            </View>
          )}
        </View>

        <View style={styles.info}>
          <View style={styles.nameRow}>
            <Text style={styles.name} numberOfLines={1}>
              {shortDisplayName(teacher.name)}
            </Text>
            {!!country?.flag && (
              <Text style={styles.flag} accessibilityLabel={country.name}>
                {country.flag}
              </Text>
            )}
          </View>
          <Text style={styles.title} numberOfLines={1}>
            {t(teacher.role)}
          </Text>
          <View style={styles.stats}>
            <View style={styles.stat}>
              {teacher.rating ? (
                <View style={styles.statTop}>
                  <Ionicons name="star" size={14} color={STAR} />
                  <Text style={styles.statValue}>{teacher.rating.toFixed(1)}</Text>
                </View>
              ) : (
                <View style={styles.newPill}>
                  <Text maxFontSizeMultiplier={FONT_CAP} style={styles.newText}>{t('Yeni')}</Text>
                </View>
              )}
              <Text maxFontSizeMultiplier={FONT_CAP} style={styles.statLabel}>{teacher.reviewCount ? t('{0} yorum', teacher.reviewCount) : t('Henüz yorum yok')}</Text>
            </View>
            <View style={styles.stat}>
              <Text style={[styles.statValue, styles.money]}>₺{num(Number(teacher.price))}</Text>
              <Text maxFontSizeMultiplier={FONT_CAP} style={styles.statLabel}>{t('50 dk ders')}</Text>
            </View>
          </View>
        </View>

        {onToggleFavorite && (
          <Pressable
            onPress={onToggleFavorite}
            hitSlop={8}
            style={styles.heart}
            accessibilityRole="button"
            accessibilityState={{ selected: !!isFavorite }}
            accessibilityLabel={isFavorite ? t('Favorilerden çıkar') : t('Favorilere ekle')}
          >
            <Ionicons name={isFavorite ? 'heart' : 'heart-outline'} size={21} color={isFavorite ? colors.red : INK} />
          </Pressable>
        )}
      </View>

      {(lessons > 0 || !!langs) && (
        <View style={styles.lines}>
          {lessons > 0 && (
            <View style={styles.line}>
              <Ionicons name="people-outline" size={16} color={colors.faint} />
              <Text style={styles.lineText} numberOfLines={1}>
                {t('{0} öğrenci', num(students))} · {t('{0} ders', num(lessons))}
              </Text>
            </View>
          )}
          {!!langs && (
            <View style={styles.line}>
              <Ionicons name="chatbubble-outline" size={15} color={colors.faint} />
              <Text style={styles.lineText} numberOfLines={1}>
                {langs}
              </Text>
            </View>
          )}
        </View>
      )}

      {showBio && (
        <Text style={styles.bio} numberOfLines={2}>
          {bio}
        </Text>
      )}

      {(onBook || onMessage) && (
        <View style={styles.cta}>
          {onBook && (
            <Pressable
              onPress={onBook}
              style={({ pressed }) => [styles.book, trialTaken && styles.bookLesson, pressed && styles.btnPressed]}
              accessibilityRole="button"
            >
              <Text maxFontSizeMultiplier={FONT_CAP} style={styles.bookText} numberOfLines={1}>
                {trialTaken ? t('Ders rezerve et') : t('Deneme dersi al')}
              </Text>
            </Pressable>
          )}
          {onMessage && (
            <Pressable
              onPress={onMessage}
              disabled={messaging}
              style={({ pressed }) => [styles.message, pressed && styles.btnPressed]}
              accessibilityRole="button"
              accessibilityState={{ busy: !!messaging }}
            >
              {messaging ? <ActivityIndicator size="small" color={INK} /> : <Text maxFontSizeMultiplier={FONT_CAP} style={styles.messageText}>{t('Mesaj')}</Text>}
            </Pressable>
          )}
        </View>
      )}
    </Pressable>
  );
}

export function TeacherPhoto({ teacher, style, initialsSize = 18 }: { teacher: Teacher; style: any; initialsSize?: number }) {
  // a photo that doesn't load (deleted from storage, no connection) left a
  // blank tile - the initials stand in, like a teacher with no photo
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [teacher.photo]);
  if (teacher.photo && !failed)
    return <Photo uri={teacher.photo} style={[style, styles.photoBg]} onError={() => setFailed(true)} />;
  return (
    <View style={[style, styles.photoBg, styles.fallback]}>
      <Text style={[styles.fallbackText, { fontSize: initialsSize }]}>{teacher.initials}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.panel,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#ececee',
    padding: 14,
    gap: 11,
    marginBottom: 12,
  },
  cardPressed: { opacity: 0.94 },
  top: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  photo: { width: 92, height: 100, borderRadius: 6, overflow: 'hidden', backgroundColor: colors.panel2 },
  photoBg: { backgroundColor: colors.panel2 },
  fallback: { alignItems: 'center', justifyContent: 'center' },
  fallbackText: { fontFamily: fonts.display, color: colors.faint },
  online: {
    position: 'absolute',
    right: 5,
    bottom: 5,
    width: 15,
    height: 15,
    borderRadius: 8,
    backgroundColor: '#3ecf7a',
    borderWidth: 2,
    borderColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  info: { flex: 1, minWidth: 0, gap: 2 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  name: { flexShrink: 1, fontFamily: fonts.tight, fontSize: 17, color: INK, letterSpacing: -0.2 },
  flag: { fontSize: 15 },
  title: { fontFamily: fonts.bodySemibold, fontSize: 13, color: colors.champagneText },
  stats: { flexDirection: 'row', gap: 18, marginTop: 8 },
  stat: { gap: 1 },
  statTop: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  statValue: { fontFamily: fonts.tight, fontSize: 16, color: INK, fontVariant: ['tabular-nums'] },
  money: { color: colors.navy },
  statLabel: { fontFamily: fonts.bodySemibold, fontSize: 11.5, color: colors.faint },
  newPill: { alignSelf: 'flex-start', height: 22, paddingHorizontal: 8, borderRadius: 6, backgroundColor: colors.champagne, justifyContent: 'center' },
  newText: { fontFamily: fonts.bodyExtraBold, fontSize: 11.5, color: colors.champagneText },
  heart: { width: 34, height: 34, borderRadius: 8, alignItems: 'center', justifyContent: 'center', marginTop: -4, marginRight: -4 },
  lines: { gap: 5 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  lineText: { flex: 1, fontFamily: fonts.bodyMedium, fontSize: 13, color: '#3a3a3e' },
  bio: { fontFamily: fonts.body, fontSize: 13.5, lineHeight: 19.5, color: '#3a3a3e' },
  cta: { flexDirection: 'row', gap: 8 },
  book: { flex: 1, height: 44, borderRadius: 6, backgroundColor: colors.petrol, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  bookLesson: { backgroundColor: colors.red },
  bookText: { fontFamily: fonts.bodyBold, fontSize: 14.5, color: '#ffffff' },
  message: {
    minWidth: 84,
    height: 44,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: '#e2e0df',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  messageText: { fontFamily: fonts.bodyBold, fontSize: 14.5, color: INK },
  btnPressed: { opacity: 0.85 },
});
