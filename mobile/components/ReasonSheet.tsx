import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { colors, fonts, radius } from '../lib/theme';
import Button from './Button';
import { useT } from '../lib/i18n';

/**
 * A question with a few reasons and, for "Diğer", a note: reporting a
 * message and blocking a student from the chat (the website's two dialogs
 * on mesajlar.html). Mounted only while it's open.
 */
export default function ReasonSheet<R extends string>({
  title,
  text,
  reasons,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  text: string;
  reasons: { value: R; label: string }[];
  confirmLabel: string;
  /** what went wrong, or null when it's done (the caller closes the sheet) */
  onConfirm: (reason: R, note: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const t = useT();
  const [reason, setReason] = useState<R>(reasons[0].value);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function confirm() {
    if (sending) return;
    setSending(true);
    setError('');
    const problem = await onConfirm(reason, reason === 'other' ? note.trim() : '');
    setSending(false);
    if (problem) setError(problem);
  }

  const close = () => {
    if (!sending) onClose();
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={close}>
      <Pressable style={styles.shade} onPress={close} accessibilityRole="button" accessibilityLabel={t('Kapat')} />
      <KeyboardAvoidingView behavior="padding" style={styles.keyboard}>
        <View style={styles.sheet}>
          <View style={styles.grab} />
          <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            <Text style={styles.title}>{title}</Text>
            <Text style={styles.text}>{text}</Text>
            <View style={{ gap: 8, marginTop: 16 }} accessibilityRole="radiogroup">
              {reasons.map((r) => {
                const on = r.value === reason;
                return (
                  <Pressable
                    key={r.value}
                    onPress={() => setReason(r.value)}
                    style={[styles.reason, on && styles.reasonOn]}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                  >
                    <View style={[styles.radio, on && styles.radioOn]}>{on && <View style={styles.radioDot} />}</View>
                    <Text style={[styles.reasonText, on && { color: colors.red }]}>{t(r.label)}</Text>
                  </Pressable>
                );
              })}
            </View>
            {reason === 'other' && (
              <TextInput
                value={note}
                onChangeText={setNote}
                multiline
                maxLength={1000}
                placeholder={t('Kısaca açıklar mısın? (isteğe bağlı)')}
                placeholderTextColor={colors.faint}
                style={styles.note}
              />
            )}
            {!!error && <Text style={styles.error}>{error}</Text>}
            <View style={styles.actions}>
              <View style={{ flex: 1 }}>
                <Button label={t('Vazgeç')} variant="outline" onPress={close} disabled={sending} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label={confirmLabel} onPress={confirm} loading={sending} />
              </View>
            </View>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  shade: { flex: 1, backgroundColor: 'rgba(10,10,10,0.45)' },
  // the limit is on this, not on the sheet: 88% of a box as tall as the sheet
  // cut its buttons off and left a gap below
  keyboard: { maxHeight: '88%' },
  sheet: {
    backgroundColor: colors.bg,
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    paddingHorizontal: 22,
    paddingTop: 10,
    paddingBottom: 34,
    flexShrink: 1,
  },
  grab: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border, marginBottom: 16 },
  title: { fontFamily: fonts.display, fontSize: 20, color: colors.ink, letterSpacing: -0.3 },
  text: { fontFamily: fonts.body, fontSize: 13.5, lineHeight: 20, color: colors.muted, marginTop: 6 },
  reason: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
  },
  reasonOn: { borderColor: colors.red, backgroundColor: colors.redSoft },
  reasonText: { flex: 1, fontFamily: fonts.bodySemibold, fontSize: 14, color: colors.ink },
  radio: { width: 18, height: 18, borderRadius: 9, borderWidth: 1.5, borderColor: colors.faint, alignItems: 'center', justifyContent: 'center' },
  radioOn: { borderColor: colors.red },
  radioDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: colors.red },
  note: {
    minHeight: 80,
    marginTop: 12,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.panel,
    padding: 12,
    fontFamily: fonts.body,
    fontSize: 14,
    color: colors.ink,
    textAlignVertical: 'top',
  },
  error: { fontFamily: fonts.bodyMedium, fontSize: 13, lineHeight: 18, color: colors.error, marginTop: 10 },
  actions: { flexDirection: 'row', gap: 10, marginTop: 18 },
});
