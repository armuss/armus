import { router } from 'expo-router';
import { useCallback, useRef, useState } from 'react';

import { useAuth } from '../lib/auth';
import { amIBlockedBy } from '../lib/blocks';
import { getTrialTeacherIds } from '../lib/credits';
import { notify } from '../lib/dialogs';
import { shortDisplayName } from '../lib/displayName';
import { useT } from '../lib/i18n';
import { getOrCreateConversation } from '../lib/messages';
import type { Teacher } from '../lib/teachers-data';
import TrialLengthSheet from './TrialLengthSheet';

/**
 * What a teacher card's buttons do, the same as on the teacher's profile
 * (app/teacher/[id].tsx): a trial asks 25 or 50 minutes first, then books
 * (signing in first if needed, back to the teacher after); once a trial
 * with that teacher is taken the button books a normal lesson; "Mesaj"
 * opens the chat. Render `sheet` once on the screen.
 */
export function useTeacherActions() {
  const t = useT();
  const { profile } = useAuth();
  const [trialIds, setTrialIds] = useState<string[]>([]);
  const [trialFor, setTrialFor] = useState<Teacher | null>(null);
  const [messagingId, setMessagingId] = useState<string | null>(null);
  // set at once: a quick second tap opened the chat twice
  const busy = useRef(false);

  const isStudent = profile?.role === 'student';
  const refreshTrials = useCallback(async () => {
    if (!profile || profile.role !== 'student') {
      setTrialIds([]);
      return;
    }
    setTrialIds(await getTrialTeacherIds(profile.id));
  }, [profile]);

  function goBook(teacher: Teacher, type: 'trial' | 'lesson', minutes?: 25 | 50) {
    if (!profile) {
      router.push({ pathname: '/(auth)/login', params: { next: `/teacher/${teacher.id}` } });
      return;
    }
    const params: Record<string, string> = { id: teacher.id, type };
    if (type === 'trial' && minutes === 25) params.duration = '25';
    router.push({ pathname: '/booking/[id]', params });
  }

  function book(teacher: Teacher) {
    if (trialIds.includes(teacher.id)) goBook(teacher, 'lesson');
    else setTrialFor(teacher);
  }

  // a demo teacher can't be written to, and a teacher doesn't message another
  const canMessage = (teacher: Teacher) => !!teacher.isRegistered && (!profile || isStudent);

  async function message(teacher: Teacher) {
    if (busy.current) return;
    if (!profile) {
      router.push({ pathname: '/(auth)/login', params: { next: `/teacher/${teacher.id}` } });
      return;
    }
    busy.current = true;
    setMessagingId(teacher.id);
    const conversation = await getOrCreateConversation(profile.id, profile.role, teacher.id);
    // a teacher who blocked this student refuses a new conversation
    const blocked = !conversation && profile.role === 'student' && (await amIBlockedBy(teacher.id));
    busy.current = false;
    setMessagingId(null);
    if (!conversation) {
      notify(
        blocked
          ? t('Bu öğretmen seni engelledi. Artık ona mesaj gönderemez ya da onunla yeni bir ders rezervasyonu yapamazsın.')
          : t('Sohbet başlatılamadı. Lütfen tekrar dene.')
      );
      return;
    }
    router.push({
      pathname: '/chat/[id]',
      params: { id: conversation.id, otherName: shortDisplayName(teacher.name), otherPhoto: teacher.photo ?? '' },
    });
  }

  const sheet = (
    <TrialLengthSheet
      visible={!!trialFor}
      lessonPrice={Number(trialFor?.price ?? 0)}
      onClose={() => setTrialFor(null)}
      onPick={(minutes) => {
        const teacher = trialFor;
        setTrialFor(null);
        if (teacher) goBook(teacher, 'trial', minutes);
      }}
    />
  );

  return { trialIds, refreshTrials, book, message, canMessage, messagingId, sheet };
}
