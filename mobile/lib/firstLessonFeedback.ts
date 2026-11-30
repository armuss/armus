import { lessonWindow, type Booking } from './bookings';
import { supabase } from './supabase';

/**
 * The six yes/no questions after a student's first lesson with a teacher
 * (migration_134.sql, first_lesson_feedback) - the same ones the website
 * asks (class.html, my-lessons.html). The answers reach the teacher's
 * profile only as totals, from 3 students up
 * (teacher_first_lesson_feedback).
 */

export type FeedbackKey =
  | 'corrected_mistakes'
  | 'asked_goals'
  | 'taught_new'
  | 'gave_speaking_time'
  | 'fit_level'
  | 'explained_clearly';

/** question: what the student is asked; statement: how the profile shows it */
export const FIRST_LESSON_QUESTIONS: { key: FeedbackKey; question: string; statement: string }[] = [
  { key: 'corrected_mistakes', question: 'Hatalarını düzeltti mi?', statement: 'Hatalarını düzeltiyor' },
  { key: 'asked_goals', question: 'Hedeflerini sordu mu?', statement: 'Hedeflerini soruyor' },
  { key: 'taught_new', question: 'Yeni bir şey öğrendin mi?', statement: 'Yeni bir şey öğretiyor' },
  { key: 'gave_speaking_time', question: 'Konuşman için yeterince zaman tanıdı mı?', statement: 'Konuşmaya zaman tanıyor' },
  { key: 'fit_level', question: 'Ders seviyene uygun muydu?', statement: 'Seviyene göre anlatıyor' },
  { key: 'explained_clearly', question: 'Konuları net anlattı mı?', statement: 'Net anlatıyor' },
];

export type FeedbackAnswers = Partial<Record<FeedbackKey, boolean>>;

// asked for up to 30 days after the lesson (the database refuses later)
const ASK_FOR_MS = 30 * 24 * 3_600_000;

// "2026-11-30 18:00" - the order the database compares lessons in
// (lesson_date + lesson_time, the teacher's own wall-clock time)
const startKey = (b: Pick<Booking, 'date' | 'time'>) => `${b.date} ${b.time}`;

/** started, not more than 30 days ago, not cancelled, no upheld "the teacher didn't come" */
function askable(b: Booking) {
  if (b.status === 'cancelled' || b.teacherNoShow) return false;
  const start = lessonWindow(b).start.getTime();
  const now = Date.now();
  return start <= now && start > now - ASK_FOR_MS;
}

/**
 * Among a student's bookings: each teacher's first lesson that wasn't
 * cancelled - the one the questions are about (Derslerim has them all).
 */
export function firstLessonIds(bookings: Booking[]): Set<string> {
  const first = new Map<string, Booking>();
  for (const b of bookings) {
    if (b.status === 'cancelled') continue;
    const seen = first.get(b.teacherId);
    if (!seen || startKey(b) < startKey(seen)) first.set(b.teacherId, b);
  }
  return new Set([...first.values()].map((b) => b.id));
}

/**
 * The teachers this student has already answered about; null when that
 * can't be read (no connection, or migration_134.sql not run yet) - then
 * nothing is asked.
 */
export async function getAnsweredTeacherIds(studentId: string): Promise<Set<string> | null> {
  const { data, error } = await supabase.from('first_lesson_feedback').select('teacher_id').eq('student_id', studentId);
  if (error || !data) return null;
  return new Set(data.map((r: any) => String(r.teacher_id)));
}

/** Derslerim: the finished lessons whose questions are still to be answered */
export function bookingsToAsk(bookings: Booking[], answeredTeachers: Set<string> | null): Set<string> {
  if (!answeredTeachers) return new Set();
  const firsts = firstLessonIds(bookings);
  return new Set(bookings.filter((b) => firsts.has(b.id) && askable(b) && !answeredTeachers.has(b.teacherId)).map((b) => b.id));
}

/** The class screen, when the student leaves: ask about this lesson? */
export async function shouldAskAbout(booking: Booking): Promise<boolean> {
  if (!askable(booking)) return false;
  const [answered, others] = await Promise.all([
    getAnsweredTeacherIds(booking.studentId),
    supabase
      .from('bookings')
      .select('id, lesson_date, lesson_time, status')
      .eq('student_id', booking.studentId)
      .eq('teacher_id', booking.teacherId),
  ]);
  if (!answered || answered.has(booking.teacherId)) return false;
  if (others.error || !others.data) return false;
  const mine = startKey(booking);
  return !others.data.some(
    (b: any) => b.id !== booking.id && b.status !== 'cancelled' && `${b.lesson_date} ${b.lesson_time}` < mine
  );
}

/** Saves the answers; true when they're saved (already saved from another device counts) */
export async function submitFirstLessonFeedback(booking: Booking, answers: FeedbackAnswers): Promise<boolean> {
  const row: Record<string, unknown> = {
    booking_id: booking.id,
    teacher_id: booking.teacherId,
    student_id: booking.studentId,
  };
  for (const q of FIRST_LESSON_QUESTIONS) row[q.key] = answers[q.key] ?? null;
  const { error } = await supabase.from('first_lesson_feedback').insert(row);
  return !error || error.code === '23505';
}

export type FeedbackStat = { key: FeedbackKey; statement: string; yes: number; answered: number };
export type FeedbackSummary = { responses: number; stats: FeedbackStat[] };

/** A teacher's totals for the profile, or null (fewer than 3 answers, or can't be read) */
export async function getTeacherFirstLessonFeedback(teacherId: string): Promise<FeedbackSummary | null> {
  const { data, error } = await supabase.rpc('teacher_first_lesson_feedback', { p_teacher_id: teacherId });
  const row = Array.isArray(data) ? data[0] : data;
  if (error || !row) return null;
  return {
    responses: Number(row.responses) || 0,
    stats: FIRST_LESSON_QUESTIONS.map((q) => ({
      key: q.key,
      statement: q.statement,
      yes: Number(row[`${q.key}_yes`]) || 0,
      answered: Number(row[`${q.key}_n`]) || 0,
    })).filter((s) => s.answered > 0),
  };
}
