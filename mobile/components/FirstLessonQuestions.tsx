import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { select } from '../lib/haptics';
import type { Booking } from '../lib/bookings';
import { notify } from '../lib/dialogs';
import { FIRST_LESSON_QUESTIONS, submitFirstLessonFeedback, type FeedbackAnswers } from '../lib/firstLessonFeedback';
import { useT } from '../lib/i18n';
import { colors, fonts } from '../lib/theme';
import Button from './Button';

const PETROL = '#1f5f5b';
const INK = '#141416';

/**
 * The six yes/no questions after a first lesson with a teacher
 * (lib/firstLessonFeedback.ts). Each one can be answered "Evet" or
 * "Hayır", or left out (a second tap clears it); at least one answer is
 * needed to send.
 *
 * card: inside a lesson's card in Derslerim - closed at first, opened by
 * its link. Otherwise the whole step after the class (with "Atla").
 */
export default function FirstLessonQuestions({
  booking,
  teacherName,
  card,
  onDone,
  onSkip,
}: {
  booking: Booking;
  teacherName: string;
  card?: boolean;
  /** the answers are saved */
  onDone: () => void;
  onSkip?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(!card);
  const [answers, setAnswers] = useState<FeedbackAnswers>({});
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const answeredCount = Object.values(answers).filter((v) => v !== undefined).length;

  function pick(key: keyof FeedbackAnswers, value: boolean) {
    select();
    setAnswers((prev) => ({ ...prev, [key]: prev[key] === value ? undefined : value }));
  }

  async function send() {
    if (savingRef.current || answeredCount === 0) return;
    savingRef.current = true;
    setSaving(true);
    const ok = await submitFirstLessonFeedback(booking, answers);
    savingRef.current = false;
    setSaving(false);
    if (!ok) {
      notify(t("Kaydedilemedi"), t("Cevapların kaydedilemedi. Lütfen tekrar dene."));
      return;
    }
    onDone();
  }

  if (!open) {
    return (
      <Pressable onPress={() => setOpen(true)} style={styles.prompt} hitSlop={6} accessibilityRole="button">
        <Text style={styles.promptText}>{t("İlk dersin hakkında 6 kısa soru →")}</Text>
      </Pressable>
    );
  }

  return (
    <View style={card ? styles.cardBox : undefined}>
      <Text style={card ? styles.cardTitle : styles.title}>{t("{0} ile ilk dersin", teacherName)}</Text>
      <Text style={styles.note}>
        {t("6 kısa soru. Cevapların isimsizdir; öğretmenin profilinde yalnızca toplamlar görünür.")}
      </Text>
      <View style={styles.list}>
        {FIRST_LESSON_QUESTIONS.map((q) => (
          <View key={q.key} style={styles.row}>
            <Text style={styles.question}>{t(q.question)}</Text>
            <View style={styles.choices} accessibilityRole="radiogroup" accessibilityLabel={t(q.question)}>
              {([true, false] as const).map((value) => {
                const on = answers[q.key] === value;
                return (
                  <Pressable
                    key={String(value)}
                    onPress={() => pick(q.key, value)}
                    style={[styles.choice, on && (value ? styles.choiceYes : styles.choiceNo)]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                    hitSlop={4}
                  >
                    <Text style={[styles.choiceText, on && styles.choiceTextOn]}>{value ? t("Evet") : t("Hayır")}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ))}
      </View>
      <View style={styles.actions}>
        <Button label={t("Gönder")} onPress={send} loading={saving} disabled={answeredCount === 0} />
        {!!onSkip && (
          <Pressable onPress={onSkip} hitSlop={8} accessibilityRole="button">
            <Text style={styles.skip}>{t("Atla")}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  prompt: { marginTop: 12, alignSelf: 'flex-start' },
  promptText: { fontFamily: fonts.bodyBold, fontSize: 13.5, color: colors.red },
  cardBox: { marginTop: 12, padding: 14, borderRadius: 6, backgroundColor: colors.champagne },
  title: { fontFamily: fonts.tight, fontSize: 26, letterSpacing: -0.8, color: INK, textAlign: 'center' },
  cardTitle: { fontFamily: fonts.tightBold, fontSize: 17, letterSpacing: -0.3, color: INK },
  note: { fontFamily: fonts.body, fontSize: 13, lineHeight: 18, color: colors.muted, marginTop: 6 },
  list: { marginTop: 14, gap: 12 },
  row: { gap: 8 },
  question: { fontFamily: fonts.bodySemibold, fontSize: 15, lineHeight: 20, color: INK },
  choices: { flexDirection: 'row', gap: 8 },
  choice: {
    flex: 1,
    height: 40,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: '#dcdce0',
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceYes: { backgroundColor: PETROL, borderColor: PETROL },
  choiceNo: { backgroundColor: INK, borderColor: INK },
  choiceText: { fontFamily: fonts.bodySemibold, fontSize: 14.5, color: INK },
  choiceTextOn: { color: '#ffffff' },
  actions: { marginTop: 18, gap: 12, alignItems: 'stretch' },
  skip: { fontFamily: fonts.bodySemibold, fontSize: 14, color: colors.muted, textAlign: 'center' },
});
