import { invokeEdge } from './edge';
import { supabase } from './supabase';
import { getLocale, tr } from './i18n';

export type LessonCredit = {
  id: string;
  teacher_id: string;
  teacher_name: string;
  status: string;
  value: number | string | null;
  source: string | null;
  transferred_at: string | null;
  created_at: string | null;
  // migration_112.sql: a credit runs out 6 months after it was given
  expires_at?: string | null;
  // migration_142.sql: the lesson length it paid for (25: a short trial)
  duration_minutes?: number | null;
};

// The student's lesson credits still on their balance. Purely for the UI -
// create-payment re-checks everything itself before waiving a charge. One
// that has run out stays 'available' until the nightly job (or longer, stuck
// with a teacher who can't teach anymore): create-payment refuses it, so it
// isn't offered here either.
export async function getAvailableCredits(studentId: string): Promise<LessonCredit[] | null> {
  const { data, error } = await supabase
    .from('lesson_credits')
    .select('*')
    .eq('student_id', studentId)
    .eq('status', 'available')
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`);
  if (error || !data) return null;
  return data as LessonCredit[];
}

// migration_110.sql: what one lesson credit covers. Mirrors create-payment's
// creditCoverage/pickCreditForBooking and bookings.js's
// armusCreditCoverage/armusPickCreditForBooking exactly - keep them in sync.
//   - its own teacher: any lesson, at the price paid for it (value)
//   - another teacher: a trial only, worth `value` - a dearer trial needs
//     the difference by card (topUp), a cheaper one leaves the rest unused
//   - moved over from a stranded package (transferred_at): worth `value`
//     with its new teacher, for any lesson
//   - value null (older credits that couldn't be matched to a payment):
//     covers the lesson in full
export const MIN_TOPUP = 1;

export type CreditCoverage = { credit: LessonCredit; bookingPrice: number; topUp: number; leftover: number };

export function creditCoverage(credit: LessonCredit, teacherId: string, type: string, price: number, minutes = 50): CreditCoverage | null {
  const sameTeacher = credit.teacher_id === teacherId;
  if (!sameTeacher && type !== 'trial') return null;
  if (credit.value === null || credit.value === undefined) {
    return { credit, bookingPrice: price, topUp: 0, leftover: 0 };
  }
  const value = Number(credit.value);
  // migration_142.sql: a credit paid for a 25-minute trial covers a longer
  // lesson only for what it's worth - the card pays the rest
  const creditMinutes = Number(credit.duration_minutes) === 25 ? 25 : 50;
  if (sameTeacher && !credit.transferred_at && creditMinutes === minutes) {
    return { credit, bookingPrice: value, topUp: 0, leftover: 0 };
  }
  // a whole lesson's credit on a 25-minute trial: covered too, but at the
  // trial's own price, and the page says the rest isn't paid back (it was
  // booked at the full lesson's price without a word)
  if (sameTeacher && !credit.transferred_at && creditMinutes > minutes) {
    return { credit, bookingPrice: Math.min(value, price), topUp: 0, leftover: Math.max(0, Math.round((value - price) * 100) / 100) };
  }
  const topUp = Math.round((price - value) * 100) / 100;
  if (topUp >= MIN_TOPUP) return { credit, bookingPrice: price, topUp, leftover: 0 };
  return { credit, bookingPrice: price, topUp: 0, leftover: Math.max(0, Math.round((value - price) * 100) / 100) };
}

// one that needs nothing by card first, then the teacher's own, then the
// closest fit, then the oldest
export function pickCreditForBooking(credits: LessonCredit[], teacherId: string, type: string, price: number, minutes = 50) {
  const rank = (o: CreditCoverage) => [
    o.topUp > 0 ? 1 : 0,
    o.credit.teacher_id === teacherId ? 0 : 1,
    o.topUp > 0 ? o.topUp : o.leftover,
    new Date(o.credit.created_at || 0).getTime(),
  ];
  const options = (credits || [])
    .map((c) => creditCoverage(c, teacherId, type, price, minutes))
    .filter((o): o is CreditCoverage => o !== null)
    .sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return 0;
    });
  return options[0] || null;
}

// migration_110.sql: one trial per teacher. A trial counts as taken unless
// it was cancelled with nothing lost - a late cancellation still counts.
// The bookings_enforce_one_trial trigger is the real gate.
export async function hasTakenTrialWith(studentId: string, teacherId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('bookings')
    .select('status, late_cancel')
    .eq('student_id', studentId)
    .eq('teacher_id', teacherId)
    .eq('type', 'trial');
  if (error || !data) return false;
  return data.some((b: any) => (b.status || 'confirmed') !== 'cancelled' || b.late_cancel === true);
}

// Every teacher this student has had a trial with (hasTakenTrialWith's rule,
// for the whole Keşfet list at once): their card offers a normal lesson
// instead of another trial.
export async function getTrialTeacherIds(studentId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('bookings')
    .select('teacher_id, status, late_cancel')
    .eq('student_id', studentId)
    .eq('type', 'trial');
  if (error || !data) return [];
  const ids = new Set<string>();
  for (const b of data as any[]) {
    if ((b.status || 'confirmed') !== 'cancelled' || b.late_cancel === true) ids.add(b.teacher_id);
  }
  return [...ids];
}

// ---- package lessons whose teacher can't teach this student anymore ------
// (banned, blocking them, account closed - migration_110.sql)

export type StrandedPackage = {
  teacherId: string;
  teacherName: string;
  lessons: number;
  totalValue: number;
  refundable: boolean;
};

export async function getStrandedPackages(): Promise<StrandedPackage[]> {
  const { data, error } = await supabase.rpc('my_stranded_package_credits');
  if (error || !Array.isArray(data)) return [];
  return data.map((r: any) => ({
    teacherId: r.teacher_id,
    teacherName: r.teacher_name,
    lessons: Number(r.lessons) || 0,
    totalValue: Number(r.total_value) || 0,
    refundable: r.refundable === true,
  }));
}

export async function refundStrandedPackage(teacherId: string) {
  const result = await invokeEdge('package-credits', { action: 'refund', teacher_id: teacherId });
  if (!result.ok) return { ok: false as const, error: result.error || tr("İşlem yapılamadı. Lütfen tekrar dene.") };
  return { ok: true as const, refundedLessons: Number(result.data.refundedLessons) || 0, refundedAmount: Number(result.data.refundedAmount) || 0 };
}

export async function transferStrandedPackage(teacherId: string, newTeacherId: string) {
  const result = await invokeEdge('package-credits', { action: 'transfer', teacher_id: teacherId, new_teacher_id: newTeacherId });
  if (!result.ok) return { ok: false as const, error: result.error || tr("İşlem yapılamadı. Lütfen tekrar dene.") };
  return { ok: true as const, transferred: Number(result.data.transferred) || 0, teacherName: String(result.data.teacherName || '') };
}

// ---- migration_112.sql: the package withdrawal right and stuck credits ---
// (my-lessons.html's credits panel). The app sells the packages and its
// checkout promises the 14-day withdrawal, but there was no way to use it -
// nor to get back credits stuck with a teacher who can't teach anymore.

// a package bought within the last 14 days, none of its lessons used
export type WithdrawablePackage = {
  paymentId: string;
  teacherName: string;
  lessons: number;
  price: number;
  withdrawUntil: string;
};

export async function getWithdrawablePackages(): Promise<WithdrawablePackage[]> {
  const { data, error } = await supabase.rpc('my_withdrawable_packages');
  if (error || !Array.isArray(data)) return [];
  return data.map((r: any) => ({
    paymentId: r.payment_id,
    teacherName: r.teacher_name,
    lessons: Number(r.lessons) || 0,
    price: Number(r.price) || 0,
    withdrawUntil: r.withdraw_until,
  }));
}

export async function withdrawPackage(paymentId: string) {
  const result = await invokeEdge('package-credits', { action: 'withdraw', payment_id: paymentId });
  if (!result.ok) return { ok: false as const, error: result.error || tr("İşlem yapılamadı. Lütfen tekrar dene.") };
  return { ok: true as const, refundedAmount: Number(result.data.refundedAmount) || 0 };
}

// lesson credits (not package lessons) that came back from a paid lesson,
// stuck with a teacher who can't teach this student anymore: back to the
// card 30 days after they got stuck (refundable_from)
export type StuckCredits = {
  teacherId: string;
  teacherName: string;
  lessons: number;
  totalValue: number;
  refundableFrom: string | null;
  refundable: boolean;
};

export async function getStuckCredits(): Promise<StuckCredits[]> {
  const { data, error } = await supabase.rpc('my_stranded_lesson_credits');
  if (error || !Array.isArray(data)) return [];
  return data.map((r: any) => ({
    teacherId: r.teacher_id,
    teacherName: r.teacher_name,
    lessons: Number(r.lessons) || 0,
    totalValue: Number(r.total_value) || 0,
    refundableFrom: r.refundable_from || null,
    refundable: r.refundable === true,
  }));
}

export async function refundStuckCredits(teacherId: string) {
  const result = await invokeEdge('package-credits', { action: 'refund_credits', teacher_id: teacherId });
  if (!result.ok) return { ok: false as const, error: result.error || tr("İşlem yapılamadı. Lütfen tekrar dene.") };
  return { ok: true as const, refundedLessons: Number(result.data.refundedLessons) || 0, refundedAmount: Number(result.data.refundedAmount) || 0 };
}

// lira in the app's language ("₺1.250" / "₺1,250"); kuruş, when there are
// any, always as two digits - "₺412,5" read like a typo for ₺412,50
export function formatMoney(amount: number | string | null | undefined) {
  const value = Number(amount) || 0;
  const kurus = Math.round(Math.abs(value) * 100) % 100 !== 0;
  return `₺${value.toLocaleString(getLocale(), kurus ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 })}`;
}
