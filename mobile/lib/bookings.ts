import { invokeEdge } from './edge';
import { supabase } from './supabase';
import { getLang, tr } from './i18n';

export type Booking = {
  id: string;
  studentId: string;
  studentName: string;
  teacherId: string;
  teacherName: string;
  type: string;
  date: string;
  dateLabel: string;
  time: string;
  teacherTimezone: string;
  /** migration_137.sql: 25 for a short trial, otherwise 50 */
  durationMinutes: number;
  price: number;
  status: string;
  cancelledBy: string | null;
  cancelledAt: string | null;
  refunded: boolean;
  // "Cancelled and Paid" (migration_105.sql): the student cancelled
  // inside the 12-hour window, nothing came back
  lateCancel: boolean;
  // an upheld teacher no-show (migration_106.sql)
  teacherNoShow: boolean;
  // migration_145.sql: the student went on to a paid lesson with this
  // teacher and then deleted the account - the trial stays earned
  trialConverted: boolean;
  // a teacher's own cancellation counted toward their monthly cap
  // (migration_107.sql)
  countsAsTeacherCancel: boolean;
  // migration_112.sql: one less than 12 hours before the lesson weighs 2
  // toward that cap
  cancelWeight: number;
  // migration_112.sql: the payment got a chargeback - not paid out until
  // the admin settles it
  payoutHold: boolean;
  createdAt: string | null;
};

export function lessonTypeLabel(type: string) {
  return type === 'trial' ? tr("Deneme Dersi") : tr("Ders");
}

// short day / month names in the app's language (read at the moment they're used)
const DAYS = {
  tr: ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'],
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
};
const MONTHS = {
  tr: ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};
const inLang = (names: Record<'tr' | 'en', string[]>) =>
  new Proxy([] as string[], { get: (_target, prop) => (names[getLang()] as any)[prop as any] });
export const DAY_NAMES: string[] = inLang(DAYS);
export const MONTH_NAMES: string[] = inLang(MONTHS);

export function formatDateLabel(dateKey: string) {
  const date = new Date(dateKey + 'T00:00:00');
  return `${date.getDate()} ${MONTH_NAMES[date.getMonth()]}, ${DAY_NAMES[date.getDay()]}`;
}

const LESSON_MINUTES = 50;
/** migration_137.sql: a trial can be 25 minutes, at half the price */
export const SHORT_TRIAL_MINUTES = 25;

/** A trial's price at that length: half the lesson price for 25 minutes, in whole lira (create-payment works it out the same way). */
export function trialPrice(lessonPrice: number, durationMinutes: number) {
  return durationMinutes === SHORT_TRIAL_MINUTES ? Math.round(Number(lessonPrice) / 2) : Number(lessonPrice);
}

// "10:00" -> "10:00 – 10:50"
export function formatTimeRange(startTime: string, durationMinutes = LESSON_MINUTES) {
  const [hours, minutes] = startTime.split(':').map(Number);
  const totalMinutes = hours * 60 + minutes + durationMinutes;

  const endHours = Math.floor(totalMinutes / 60) % 24;
  const endMinutes = totalMinutes % 60;

  const endTime = String(endHours).padStart(2, '0') + ':' + String(endMinutes).padStart(2, '0');
  return `${startTime} – ${endTime}`;
}

// Every half-hour lesson start time in a day: "00:00", "00:30", ... "23:30".
export function allTimeSlots(): string[] {
  const slots: string[] = [];
  for (let h = 0; h < 24; h++) {
    for (const m of [0, 30]) {
      slots.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    }
  }
  return slots;
}

function hashCode(str: string) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export type Slot = { time: string; available: boolean };
/** minutes: how long that lesson is (25 for a short trial); left out, 50 */
export type BusyTime = { date: string; time: string; status?: string; minutes?: number };

// The web app used to key this same precedence check off
// Object.keys(availabilityDates).length - which can't tell "teacher never
// touched the date-specific editor" apart from "teacher intentionally
// cleared every slot and saved" (availability_dates defaults to '{}' for
// every profile). Fixed there to check the explicit `_set` sentinel the
// save handler now always writes instead (see bookings.js); this mirrors
// that fix so mobile reads the exact same convention rather than relying
// on the incidental fact that a saved-but-empty calendar still carries at
// least the `_set` key itself.
type AvailabilityDates = Record<string, string[] | boolean>;

// The weekly timeline (a recurring day-of-week pattern) wins when the
// teacher has saved through the date-specific editor at least once;
// otherwise the older weekly_availability pattern; otherwise a
// deterministic mock for demo teachers with neither. busyTimes (see
// getTeacherBusyTimes) - a time already booked by anyone is never offered
// again regardless of what the teacher's own availability says, mirroring
// armusSlotsForDate (bookings.js) exactly so the mobile picker can't offer
// a slot the web picker already knows is taken.
// The first moment a lesson with this teacher can be booked: now, plus the
// teacher's notice (migration_144.sql - 12 or 24 hours; the demo teachers
// have none). create-payment refuses anything earlier.
export function earliestBookable(teacher?: { minNoticeHours?: number } | null): number {
  return Date.now() + (teacher?.minNoticeHours ?? 0) * 3_600_000;
}

export function slotsForDate(
  teacher: { id: string; weeklyAvailability?: string[][] | null; availabilityDates?: AvailabilityDates | null },
  dateKey: string,
  dayOfWeek: number,
  busyTimes?: BusyTime[],
  /** how long the new lesson is (25 for a short trial) */
  newLessonMinutes = LESSON_MINUTES
): Slot[] {
  const allSlots = allTimeSlots();

  // A lesson runs 50 minutes on a 30-minute grid, so a lesson booked at
  // 10:00 (until 10:50) also overlaps the 10:30 slot - an exact-time match
  // alone left every slot 30 minutes after a booking looking open, and
  // booking it only failed server-side (AR001). Each side counts with its
  // own length: after a 25-minute trial at 10:00 the 10:30 slot is free. A
  // slot near midnight can also overlap the adjacent date's. Mirrors
  // armusSlotsForDate (bookings.js) exactly.
  const minutesOf = (time: string) => {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  };
  const shiftDateKey = (key: string, deltaDays: number) => {
    const d = new Date(key + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + deltaDays);
    return d.toISOString().slice(0, 10);
  };
  const prevDateKey = shiftDateKey(dateKey, -1);
  const nextDateKey = shiftDateKey(dateKey, 1);
  const DAY_MINUTES = 24 * 60;
  const busyMinutesByDate = new Map<string, { start: number; length: number }[]>();
  (busyTimes || []).forEach((b) => {
    if (b.status === 'cancelled') return;
    if (b.date !== dateKey && b.date !== prevDateKey && b.date !== nextDateKey) return;
    busyMinutesByDate.set(b.date, [...(busyMinutesByDate.get(b.date) || []), { start: minutesOf(b.time), length: Number(b.minutes) || LESSON_MINUTES }]);
  });
  const overlapsBusySlot = (time: string) => {
    const m = minutesOf(time);
    const hits = (key: string, shift: number) =>
      (busyMinutesByDate.get(key) || []).some((b) => m < b.start + shift + b.length && b.start + shift < m + newLessonMinutes);
    return hits(dateKey, 0) || hits(prevDateKey, -DAY_MINUTES) || hits(nextDateKey, DAY_MINUTES);
  };

  if (teacher.availabilityDates && teacher.availabilityDates._set === true) {
    const daySlots = (teacher.availabilityDates[String(dayOfWeek)] as string[] | undefined) || [];
    return allSlots.map((time) => ({ time, available: daySlots.includes(time) && !overlapsBusySlot(time) }));
  }

  if (teacher.weeklyAvailability) {
    const daySlots = teacher.weeklyAvailability[dayOfWeek] || [];
    return allSlots.map((time) => ({ time, available: daySlots.includes(time) && !overlapsBusySlot(time) }));
  }

  return allSlots.map((time) => {
    const n = hashCode(teacher.id + dateKey + time);
    return { time, available: n % 3 !== 0 && !overlapsBusySlot(time) };
  });
}

// Every half-hour slot open, for "any free time of the teacher's own"
// (a teacher proposing a new time for a lesson)
export const ANY_TIME_AVAILABILITY: AvailabilityDates = Object.assign(
  { _set: true },
  ...[0, 1, 2, 3, 4, 5, 6].map((d) => ({ [d]: allTimeSlots() }))
);

// Every non-cancelled booking's date+time for a teacher, with no student
// identity attached (see get-teacher-busy-times's own header comment for
// why this has to go through a service-role Edge Function rather than a
// plain client query). Mirrors armusGetTeacherBusyTimes (bookings.js).
export async function getTeacherBusyTimes(teacherId: string): Promise<BusyTime[]> {
  const { data, error } = await supabase.functions.invoke('get-teacher-busy-times', { body: { teacherId } });
  if (error || !data || !data.busy) return [];
  return data.busy;
}

function mapBookingRow(row: any): Booking {
  return {
    id: row.id,
    studentId: row.student_id,
    studentName: row.student_name,
    teacherId: row.teacher_id,
    teacherName: row.teacher_name,
    type: row.type,
    date: row.lesson_date,
    dateLabel: formatDateLabel(row.lesson_date),
    time: row.lesson_time,
    teacherTimezone: row.teacher_timezone || 'Europe/Istanbul',
    durationMinutes: Number(row.duration_minutes) === SHORT_TRIAL_MINUTES ? SHORT_TRIAL_MINUTES : LESSON_MINUTES,
    price: row.price,
    status: row.status || 'confirmed',
    cancelledBy: row.cancelled_by ?? null,
    cancelledAt: row.cancelled_at ?? null,
    refunded: row.refunded === true,
    lateCancel: row.late_cancel === true,
    teacherNoShow: row.teacher_no_show === true,
    trialConverted: row.trial_converted === true,
    countsAsTeacherCancel: row.counts_as_teacher_cancel === true,
    cancelWeight: Number(row.cancel_weight) || 1,
    payoutHold: row.payout_hold === true,
    createdAt: row.created_at ?? null,
  };
}

// null when the read failed (no connection) - Derslerim tells that apart
// from a student who simply has no lessons
export async function getBookingsForStudent(studentId: string): Promise<Booking[] | null> {
  const { data, error } = await supabase
    .from('bookings')
    .select('*')
    .eq('student_id', studentId)
    .order('lesson_date', { ascending: true })
    .order('lesson_time', { ascending: true });

  if (error || !data) return null;
  return data.map(mapBookingRow);
}

// PostgREST answers at most 1000 rows a request, and this list runs oldest
// first: a teacher with more than 1000 bookings (cancelled ones count) lost
// the newest ones - their upcoming lessons among them - from the Bugün tab,
// the students list and the earnings. Read page by page instead (id breaks
// ties, so no row falls between two pages). null when a read fails.
const TEACHER_BOOKINGS_PAGE = 1000;

export async function getAllBookingsForTeacher(teacherId: string): Promise<Booking[] | null> {
  const rows: any[] = [];
  for (let from = 0; ; from += TEACHER_BOOKINGS_PAGE) {
    const { data, error } = await supabase
      .from('bookings')
      .select('*')
      .eq('teacher_id', teacherId)
      .order('lesson_date', { ascending: true })
      .order('lesson_time', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + TEACHER_BOOKINGS_PAGE - 1);
    if (error || !data) return null;
    rows.push(...data);
    if (data.length < TEACHER_BOOKINGS_PAGE) break;
  }
  return rows.map(mapBookingRow);
}

export async function getBookingsForTeacher(teacherId: string): Promise<Booking[]> {
  return (await getAllBookingsForTeacher(teacherId)) ?? [];
}

// A single booking by id - RLS already restricts this to the student, the
// teacher, or an admin, so a non-participant just gets null back, same as
// a booking that doesn't exist at all.
// 'error' when it couldn't be read (no connection).
export async function loadBookingById(bookingId: string): Promise<Booking | null | 'error'> {
  const { data, error } = await supabase.from('bookings').select('*').eq('id', bookingId).maybeSingle();

  // 22P02: not a booking id at all (a broken link)
  if (error) return error.code === '22P02' ? null : 'error';
  return data ? mapBookingRow(data) : null;
}

// A stable, hard-to-guess Jitsi Meet room name derived from the booking id
// - both participants compute the same name independently.
export function roomNameForBooking(bookingId: string) {
  return 'armus-lesson-' + String(bookingId).replace(/-/g, '');
}

// lesson_date/lesson_time are plain wall-clock strings with no zone of
// their own - they mean whatever the TEACHER's calendar grid meant when
// they set their availability, in the teacher's own local time
// (booking.teacherTimezone, migration_37.sql). This turns them into the
// real UTC instant, correctly handling DST for any zone - mirrors the
// web app's armusZonedTimeToUtc (bookings.js) exactly: format a UTC
// guess back in the target zone, see how far off the wall-clock reading
// is, and shift by that difference. Without this, a device whose OS
// timezone isn't Europe/Istanbul (a user currently abroad, or simply a
// phone set to UTC) computed the join window against the wrong instant,
// off by exactly the timezone difference - shown "too early" for a
// lesson already in progress, or let into/locked out of the room hours
// off from the real scheduled time.
export function zonedTimeToUtc(dateStr: string, timeStr: string, timeZone: string): Date {
  const guess = new Date(`${dateStr}T${timeStr}:00Z`);
  // the zone's UTC offset (ms) at one instant
  const offsetAt = (instant: Date) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: timeZone || 'Europe/Istanbul',
        hour12: false,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).formatToParts(instant).map((p) => [p.type, p.value])
    );
    const hour = parts.hour === '24' ? 0 : Number(parts.hour);
    const asIfUtc = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      hour, Number(parts.minute), Number(parts.second)
    );
    return asIfUtc - instant.getTime();
  };
  // The offset is read a second time at the first answer: the guess sits
  // hours away from the real instant, so on a DST-change day it could fall
  // on the other side of the change - a 03:30 New York lesson on the day
  // the clocks go forward came out an hour late (and the database, which
  // converts it correctly, refused a report the app allowed).
  const first = new Date(guess.getTime() - offsetAt(guess));
  return new Date(guess.getTime() - offsetAt(first));
}

// The same moment's date and time on another zone's clock. A lesson keeps
// the zone it was booked in; a teacher's open hours are in the zone they're
// in now - to compare the two, one has to be moved. Mirrors armusMoveToZone
// (bookings.js).
export function moveToZone(dateKey: string, time: string, fromZone: string, toZone: string): { date: string; time: string } {
  if (!toZone || fromZone === toZone) return { date: dateKey, time };
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: toZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(zonedTimeToUtc(dateKey, time, fromZone)).map((part) => [part.type, part.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}

const JOIN_EARLY_MINUTES = 15;
const JOIN_LATE_GRACE_MINUTES = 15;

// Only the three fields lessonWindow/isBookingPast actually need - lets
// both take a raw snake_case DB row (teachers.ts builds one of these
// inline from lesson_date/lesson_time/teacher_timezone) without forcing
// it through the full mapped Booking shape first.
// durationMinutes: a short trial's 25 (migration_137.sql); left out, 50
type BookingTiming = { date: string; time: string; teacherTimezone: string; durationMinutes?: number };

/** how long this booking runs - 25 for a short trial, otherwise 50 */
export function lessonMinutes(booking: { durationMinutes?: number } | null | undefined) {
  return booking?.durationMinutes === SHORT_TRIAL_MINUTES ? SHORT_TRIAL_MINUTES : LESSON_MINUTES;
}

export function lessonWindow(booking: BookingTiming) {
  const start = zonedTimeToUtc(booking.date, booking.time, booking.teacherTimezone);
  const end = new Date(start.getTime() + lessonMinutes(booking) * 60000);
  const joinsFrom = new Date(start.getTime() - JOIN_EARLY_MINUTES * 60000);
  const joinsUntil = new Date(end.getTime() + JOIN_LATE_GRACE_MINUTES * 60000);
  return { start, end, joinsFrom, joinsUntil };
}

export function canJoinLessonNow(booking: BookingTiming) {
  const { joinsFrom, joinsUntil } = lessonWindow(booking);
  const now = new Date();
  return now >= joinsFrom && now <= joinsUntil;
}

// A booking counts as "past" once the lesson's real end instant has
// passed - not when booking.date (a wall-clock date in the TEACHER's own
// timezone) is less than a UTC-based "today" string, which disagreed by
// a day for any viewer whose local date had already turned over (or
// hadn't yet) relative to UTC, right around midnight in either direction.
export function isBookingPast(booking: BookingTiming): boolean {
  return lessonWindow(booking).end.getTime() < Date.now();
}

// A booking's date/time, converted from the teacher's own local time
// into the CURRENT VIEWER's own local time - what a student should
// actually be shown when asked "when is this lesson", regardless of
// which country either of them is in. Mirrors the web app's
// armusFormatLessonWhen (bookings.js) exactly: start/end are real Date
// instants, and every get*() call below already reads them back in the
// device's own local timezone, with no extra conversion needed.
export function formatLessonWhenForViewer(booking: BookingTiming) {
  const { start, end } = lessonWindow(booking);
  const dateLabel = `${start.getDate()} ${MONTH_NAMES[start.getMonth()]}, ${DAY_NAMES[start.getDay()]}`;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const startLabel = `${pad2(start.getHours())}:${pad2(start.getMinutes())}`;
  const endLabel = `${pad2(end.getHours())}:${pad2(end.getMinutes())}`;
  return { start, end, dateLabel, time: startLabel, timeRange: `${startLabel} – ${endLabel}` };
}

function isSameLocalDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

// Whether a booking's lesson starts on the VIEWER's own current local
// calendar date - used to decide whether to show a "you can join later
// today" hint. Comparing item.date (a wall-clock date in the TEACHER's
// own timezone) against a UTC-based "today" string used to disagree by a
// day for any viewer whose local date had already turned over (or
// hadn't yet) relative to UTC.
export function isBookingToday(booking: BookingTiming): boolean {
  return isSameLocalDay(lessonWindow(booking).start, new Date());
}

// "today" as a calendar date in the given timezone (the teacher's - lesson
// dates are wall-clock dates in it). A plain local Date, only for
// calendar arithmetic. Mirrors armusTeacherToday (reschedule.js).
export function todayIn(timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date()).map((p) => [p.type, p.value])
  );
  return new Date(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
}

export function localDateKey(date: Date) {
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

// ---- cancelling (cancel-booking Edge Function) ----------------------------

// Preply's 12-hour window - mirrors cancel-booking's FREE_CANCEL_HOURS
export const FREE_CANCEL_HOURS = 12;
// migration_107.sql's bookings_enforce_teacher_cancel_limit is the real gate
export const TEACHER_MONTHLY_CANCEL_LIMIT = 3;

export function hoursUntilLesson(booking: BookingTiming) {
  return (lessonWindow(booking).start.getTime() - Date.now()) / 3_600_000;
}

// cancel-booking refuses the moment the lesson STARTS, so the buttons go
// away then too (not only once it has ended)
export function bookingCancellable(booking: BookingTiming & { status: string }) {
  return booking.status !== 'cancelled' && lessonWindow(booking).start.getTime() > Date.now();
}

// a regular lesson the student cancelled inside the 12-hour window: paid
// to the teacher once its time passes
export function isPaidLateCancel(booking: Booking) {
  return booking.status === 'cancelled' && booking.lateCancel && booking.type === 'lesson';
}

// this calendar month's own cancellations, in the teacher's timezone. A
// last-minute one weighs 2 (migration_112.sql's cancel_weight, which the
// server's cap sums) - counting rows showed a teacher more cancellations
// left than they had. Mirrors armusTeacherCancelsThisMonth (bookings.js).
export function teacherCancelsThisMonth(bookings: Booking[], timeZone: string) {
  const monthKey = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'Europe/Istanbul', year: 'numeric', month: '2-digit' }).format(d);
  const current = monthKey(new Date());
  return bookings
    .filter((b) => b.countsAsTeacherCancel && b.cancelledAt && monthKey(new Date(b.cancelledAt)) === current)
    .reduce((sum, b) => sum + (b.cancelWeight || 1), 0);
}

// what cancelling this lesson now would take off that cap
export function teacherCancelWeight(booking: BookingTiming) {
  return hoursUntilLesson(booking) < FREE_CANCEL_HOURS ? 2 : 1;
}

export async function cancelBooking(
  bookingId: string
): Promise<{ ok: true; refunded: boolean; lateCancel: boolean } | { ok: false; error: string; limitReached?: boolean }> {
  const result = await invokeEdge('cancel-booking', { booking_id: bookingId });
  if (!result.ok) {
    return { ok: false, error: result.error || tr("Ders iptal edilemedi. Lütfen tekrar dene."), limitReached: !!result.body?.limitReached };
  }
  return { ok: true, refunded: !!result.data.refunded, lateCancel: !!result.data.lateCancel };
}

// ---- moving a lesson (reschedule-booking Edge Function, migration_107.sql) --

export type RescheduleRequest = {
  id: string;
  bookingId: string;
  requestedBy: 'student' | 'teacher';
  newDate: string;
  newTime: string;
};

// open requests on these bookings (RLS: only the lesson's own student,
// teacher or an admin gets rows back), keyed by booking id
export async function getPendingRescheduleRequests(bookingIds: string[]): Promise<Record<string, RescheduleRequest>> {
  const ids = bookingIds.filter(Boolean);
  if (!ids.length) return {};
  const { data, error } = await supabase.from('reschedule_requests').select('*').in('booking_id', ids).eq('status', 'pending');
  if (error || !data) return {};
  return Object.fromEntries(
    data.map((r: any) => [
      r.booking_id,
      { id: r.id, bookingId: r.booking_id, requestedBy: r.requested_by, newDate: r.new_date, newTime: r.new_time },
    ])
  );
}

// migration_112.sql's limits, the website's constants (bookings.js): a
// student can move one lesson at most 2 times, a teacher can propose a new
// time at most 2 times per lesson.
export const MAX_STUDENT_MOVES = 2;
export const MAX_TEACHER_PROPOSALS = 2;

// { [bookingId]: { studentMoves, teacherProposals } } - armusGetRescheduleCounts
export async function getRescheduleCounts(
  bookingIds: string[]
): Promise<Record<string, { studentMoves: number; teacherProposals: number }>> {
  const ids = bookingIds.filter(Boolean);
  if (!ids.length) return {};
  const { data, error } = await supabase.from('reschedule_requests').select('booking_id, requested_by, status').in('booking_id', ids);
  if (error || !data) return {};
  const counts: Record<string, { studentMoves: number; teacherProposals: number }> = {};
  data.forEach((r: any) => {
    const c = (counts[r.booking_id] = counts[r.booking_id] || { studentMoves: 0, teacherProposals: 0 });
    if (r.requested_by === 'student' && r.status === 'accepted') c.studentMoves++;
    if (r.requested_by === 'teacher') c.teacherProposals++;
  });
  return counts;
}

async function invokeReschedule(body: Record<string, unknown>, fallback: string) {
  const result = await invokeEdge('reschedule-booking', body);
  if (!result.ok) return { ok: false as const, error: result.error || fallback };
  return { ok: true as const, applied: !!result.data.applied };
}

// applied: the lesson moved right away (student, 12+ hours ahead);
// otherwise a request now waits for the other side
export function rescheduleBooking(bookingId: string, newDate: string, newTime: string) {
  return invokeReschedule(
    { action: 'request', booking_id: bookingId, new_date: newDate, new_time: newTime },
    tr("Dersin saati değiştirilemedi.")
  );
}

export function respondReschedule(requestId: string, accept: boolean) {
  return invokeReschedule({ action: 'respond', request_id: requestId, accept }, tr("İsteğe yanıt verilemedi."));
}

export function withdrawReschedule(requestId: string) {
  return invokeReschedule({ action: 'withdraw', request_id: requestId }, tr("İstek geri çekilemedi."));
}

// "14 Eki, Çar · 15:00 – 15:50" in the viewer's own time
// durationMinutes: a 25-minute trial's new time ends 25 minutes later, not 50
export function formatRescheduleSlot(dateKey: string, time: string, teacherTimezone: string, durationMinutes?: number | null) {
  const when = formatLessonWhenForViewer({ date: dateKey, time, teacherTimezone, durationMinutes: durationMinutes ?? undefined });
  return `${when.dateLabel} · ${when.timeRange}`;
}

// "2 gün 4 saat" / "3 saat 20 dakika" / "12 dakika" until a moment
export function formatTimeUntil(target: Date) {
  return formatMinutes(Math.ceil((target.getTime() - Date.now()) / 60000));
}

export function formatMinutes(minutesFromNow: number) {
  const totalMinutes = Math.max(0, minutesFromNow);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? tr("{0} gün {1} saat", days, hours) : tr("{0} gün", days);
  if (hours > 0) return minutes > 0 ? tr("{0} saat {1} dakika", hours, minutes) : tr("{0} saat", hours);
  return tr("{0} dakika", minutes);
}
