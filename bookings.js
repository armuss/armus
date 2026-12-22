/*
 * ARMUS - bookings backed by Supabase.
 * Both demo teachers (teachers-data.js, no real account) and approved
 * self-registered teachers (see marketplace.js) can be booked - demo
 * teacher ids are plain strings, real teacher ids are profile UUIDs,
 * so teacher_id is stored as plain text rather than a strict FK.
 */

// Every lesson of one person, oldest first. The API gives at most 1000 rows
// a call, and oldest-first means the newest ones were the ones missing - so
// it's read page by page (the app does the same, mobile/lib/bookings.ts).
// A failed read gives an empty list with .failed set, so a page can say so
// instead of "you have no lessons".
async function armusFetchBookings(column, personId) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await armusSupabase
      .from("bookings")
      .select("*")
      .eq(column, personId)
      .order("lesson_date", { ascending: true })
      .order("lesson_time", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      const failed = [];
      failed.failed = true;
      return failed;
    }
    rows.push(...data);
    if (data.length < PAGE) return rows.map(armusMapBookingRow);
  }
}

function armusGetBookingsForStudent(studentId) {
  return armusFetchBookings("student_id", studentId);
}

function armusGetBookingsForTeacher(teacherId) {
  return armusFetchBookings("teacher_id", teacherId);
}

// the note a page shows at its top when its lessons couldn't be read
function armusShowLoadFailed(container) {
  if (!container || document.getElementById("armusLoadFailed")) return;
  const box = document.createElement("div");
  box.id = "armusLoadFailed";
  box.setAttribute("role", "alert");
  box.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px;margin:0 0 18px;padding:14px 16px;border-radius:12px;border:1px solid rgba(220,90,90,.35);background:#fdf1f0;color:#b3261e;font-size:13.5px;line-height:1.5;";
  const text = document.createElement("span");
  text.textContent = armusT("common.lessonsLoadFailed", "Derslerin yüklenemedi, aşağıdaki bilgiler eksik olabilir.");
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "btn";
  retry.textContent = armusT("common.retry", "Tekrar dene");
  retry.addEventListener("click", () => window.location.reload());
  box.append(text, retry);
  container.prepend(box);
}

// Every non-cancelled booking's date+time for a teacher, with no student
// identity attached - bookings_select_participant (schema.sql) only lets
// a signed-in student see their *own* bookings, so a prospective student
// browsing a teacher's calendar can never see that someone else already
// took a slot via a plain client query. Goes through the
// get-teacher-busy-times Edge Function (service role) instead, which
// deliberately returns only { date, time, minutes } - used by
// armusSlotsForDate to grey out already-taken slots. The times are in the
// teacher's current timezone, like their open hours.
async function armusGetTeacherBusyTimes(teacherId) {

  const { data, error } = await armusSupabase.functions.invoke("get-teacher-busy-times", {
    body: { teacherId },
  });

  if (error || !data || !data.busy) {
    const failed = [];
    failed.failed = true;
    return failed;
  }
  return data.busy;
}

// A single booking by id - RLS (bookings_select_participant) already
// makes sure only the student, the teacher, or an admin can ever get a
// row back, so a non-participant querying someone else's booking id
// just gets null, same as a booking that doesn't exist.
async function armusGetBookingById(bookingId) {

  const { data, error } = await armusSupabase
    .from("bookings")
    .select("*")
    .eq("id", bookingId)
    .maybeSingle();

  if (error || !data) return null;
  return armusMapBookingRow(data);
}

// create-payment takes a lesson at most this many days ahead
const ARMUS_BOOKING_MAX_DAYS = 60;

const ARMUS_DAY_NAMES = ["Paz", "Pzt", "Sal", "Çar", "Per", "Cum", "Cmt"];
const ARMUS_MONTH_NAMES = [
  "Oca", "Şub", "Mar", "Nis", "May", "Haz",
  "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"
];
const ARMUS_DAY_NAMES_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ARMUS_MONTH_NAMES_EN = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

// Language-aware day/month name arrays - reads the current toggle state
// (i18n.js), so every date display built from these follows the site's
// language without needing its own translation dictionary entries.
function armusDayNames() {
  return (typeof armusGetLang === "function" && armusGetLang() === "en") ? ARMUS_DAY_NAMES_EN : ARMUS_DAY_NAMES;
}
function armusMonthNames() {
  return (typeof armusGetLang === "function" && armusGetLang() === "en") ? ARMUS_MONTH_NAMES_EN : ARMUS_MONTH_NAMES;
}

// "2026-08-10" -> "10 Ağustos, Pzt" (or "Aug 10, Mon" in English)
function armusFormatDateLabel(dateKey) {
  const date = new Date(dateKey + "T00:00:00");
  const months = armusMonthNames();
  const days = armusDayNames();
  return (typeof armusGetLang === "function" && armusGetLang() === "en")
    ? `${months[date.getMonth()]} ${date.getDate()}, ${days[date.getDay()]}`
    : `${date.getDate()} ${months[date.getMonth()]}, ${days[date.getDay()]}`;
}

// booking rows come back with snake_case columns; expose the same
// camelCase shape the rest of the app already expects.
function armusMapBookingRow(row) {
  return {
    id: row.id,
    studentId: row.student_id,
    studentName: row.student_name,
    teacherId: row.teacher_id,
    teacherName: row.teacher_name,
    type: row.type,
    date: row.lesson_date,
    dateLabel: armusFormatDateLabel(row.lesson_date),
    time: row.lesson_time,
    teacherTimezone: row.teacher_timezone || "Europe/Istanbul",
    // migration_137.sql: 25 for a short trial, otherwise 50
    durationMinutes: Number(row.duration_minutes) === 25 ? 25 : 50,
    price: row.price,
    status: row.status || "confirmed",
    cancelledBy: row.cancelled_by,
    refunded: row.refunded,
    lateCancel: row.late_cancel === true,
    teacherNoShow: row.teacher_no_show === true,
    // migration_145.sql: the student went on to a paid lesson with this
    // teacher and then deleted the account - the trial stays earned
    trialConverted: row.trial_converted === true,
    cancelledAt: row.cancelled_at || null,
    countsAsTeacherCancel: row.counts_as_teacher_cancel === true,
    cancelWeight: Number(row.cancel_weight) || 1,
    technicalIssue: row.technical_issue === true,
    payoutHold: row.payout_hold === true,
    createdAt: row.created_at,
  };
}

// lesson_date/lesson_time (and paid/date/time query-string pairs from
// iyzico's redirect) are plain wall-clock strings with no zone of their
// own - they mean whatever the TEACHER's calendar grid meant when they
// set their availability, in the teacher's own local time (see
// migration_37.sql). This turns one back into the real UTC instant it
// actually refers to, correctly handling DST for any IANA zone (not just
// Europe/Istanbul, which has none) - the standard "double conversion"
// trick: format a UTC guess back in the target zone, see how far off the
// wall-clock reading is, and shift by that difference.
function armusZonedTimeToUtc(dateStr, timeStr, timeZone) {
  const guess = new Date(`${dateStr}T${timeStr}:00Z`);
  // the zone's UTC offset (ms) at one instant
  const offsetAt = (instant) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: timeZone || "Europe/Istanbul",
        hour12: false,
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      }).formatToParts(instant).map((p) => [p.type, p.value]),
    );
    const hour = parts.hour === "24" ? 0 : Number(parts.hour);
    const asIfUtc = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      hour, Number(parts.minute), Number(parts.second),
    );
    return asIfUtc - instant.getTime();
  };
  // read the offset a second time at the first answer: the guess sits hours
  // away from the real instant, so on a daylight-saving change day it can
  // fall on the other side of the change (01:30 Berlin on the spring-forward
  // day came out an hour early) - mobile/lib/bookings.ts does the same
  const first = new Date(guess.getTime() - offsetAt(guess));
  return new Date(guess.getTime() - offsetAt(first));
}

// The current viewer's own IANA zone, straight from their browser - used
// to show a booking's date/time converted into whatever zone the person
// looking at it is actually in right now, wherever in the world that is.
function armusViewerTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Istanbul";
  } catch (err) {
    return "Europe/Istanbul";
  }
}

// A booking's date/time, converted from the teacher's own local time
// (however that booking's slot was defined) into the CURRENT VIEWER's
// own local time - what a student or teacher should actually be shown
// when asked "when is this lesson", regardless of which country either
// of them is in. Language-aware like armusFormatDateLabel/armusFormatTimeRange.
function armusFormatLessonWhen(booking) {
  const start = armusZonedTimeToUtc(booking.date, booking.time, booking.teacherTimezone);
  const end = new Date(start.getTime() + armusLessonMinutes(booking) * 60000);
  const lang = (typeof armusGetLang === "function" && armusGetLang() === "en") ? "en-US" : "tr-TR";
  const dateLabel = start.toLocaleDateString(lang, { day: "numeric", month: "long", weekday: "short" });
  const startLabel = start.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  const endLabel = end.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  return { start, end, dateLabel, timeRange: `${startLabel} – ${endLabel}` };
}

// A trial only counts as real earnings for the teacher once the student
// has "converted" - either a real (non-trial) lesson booking with this
// same teacher, or a package purchase with them (a lesson_credits row -
// migration_28.sql - with no source_booking_id, meaning it came from
// buying a package - migration_29.sql - rather than a cancellation
// refund, which always sets source_booking_id). Until then the trial fee
// stays with ARMUS (see PROJECT_SUMMARY.md's trial-lesson design) - this
// only affects how much of the booking's price counts as the teacher's
// earnings, never the booking itself.
//
// allBookings: every booking for this teacher (mapped rows, camelCase).
// credits: this teacher's own lesson_credits rows (raw, snake_case) -
// requires the lesson_credits_select_teacher policy (migration_30.sql).
function armusTrialCountsAsEarned(booking, allBookings, credits) {

  if (booking.type !== "trial") return true;
  if (booking.trialConverted) return true;

  const hasRealLesson = (allBookings || []).some(b =>
    b.id !== booking.id &&
    b.studentId === booking.studentId &&
    b.teacherId === booking.teacherId &&
    b.type === "lesson" &&
    b.status !== "cancelled"
  );

  // a package bought with this teacher (migration_110.sql's source;
  // older rows only had "no source booking" to go on, which also caught
  // paid-but-slot-taken credits). A refunded package never converted.
  const hasConversionCredit = (credits || []).some(c =>
    c.student_id === booking.studentId &&
    c.teacher_id === booking.teacherId &&
    (c.source === "package" || (!c.source && !c.source_booking_id)) &&
    c.status !== "refunded"
  );

  if (!hasRealLesson && !hasConversionCredit) return false;

  // A student can end up with more than one trial booking against the
  // same teacher (a stale/repeated booking link) - without this, every
  // one of them would independently pass the checks above off the same
  // single real lesson/credit, double- (or more-) counting one
  // conversion event into a teacher's earnings. Only the earliest trial
  // (by creation time) for this student-teacher pair is ever credited.
  //
  // Cancelled trials are excluded from that earliest-trial search: a
  // cancelled first trial never converted anything, so it must never
  // block a later, genuinely-converted trial with the same teacher from
  // being the one that gets credited - otherwise a returning student's
  // real second trial (after cancelling/rescheduling their first one)
  // would leave this always pointing at the dead first trial, and the
  // teacher would never get paid for the trial that actually happened.
  const earliestTrialId = (allBookings || [])
    .filter(b => b.type === "trial" && b.studentId === booking.studentId && b.teacherId === booking.teacherId && b.status !== "cancelled")
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))[0]?.id;

  return booking.id === earliestTrialId;
}

// migration_110.sql: one trial per teacher. A trial counts as taken
// unless it was cancelled with nothing lost - a late cancellation still
// counts. bookings: this student's mapped rows. The bookings_enforce_one_trial
// trigger is the real gate; this only lets the pages offer a regular
// lesson instead of a trial that would be refused.
function armusHasTakenTrialWith(bookings, teacherId) {
  return (bookings || []).some(b =>
    b.teacherId === teacherId &&
    b.type === "trial" &&
    (b.status !== "cancelled" || b.lateCancel)
  );
}

// migration_110.sql: what one lesson credit covers. Mirrors create-payment's
// creditCoverage/pickCreditForBooking exactly - keep them in sync
// (booking.html shows what this says, create-payment decides).
//   - its own teacher: any lesson, at the price paid for it (value) - a
//     later price rise costs the student nothing, and that's what the
//     teacher is paid for it
//   - another teacher: a trial only, worth `value` - a dearer trial needs
//     the difference by card (topUp), a cheaper one leaves the rest unused
//     (leftover, not paid back)
//   - moved over from a stranded package (transferred_at): worth `value`
//     with its new teacher, for any lesson
//   - value null (older credits that couldn't be matched to a payment):
//     covers the lesson in full
// Returns null when the credit doesn't apply, else
// { credit, bookingPrice, topUp, leftover }.
const ARMUS_MIN_TOPUP = 1;

function armusCreditCoverage(credit, teacherId, type, price, minutes = 50) {
  const sameTeacher = credit.teacher_id === teacherId;
  if (!sameTeacher && type !== "trial") return null;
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
  if (topUp >= ARMUS_MIN_TOPUP) return { credit, bookingPrice: price, topUp, leftover: 0 };
  return { credit, bookingPrice: price, topUp: 0, leftover: Math.max(0, Math.round((value - price) * 100) / 100) };
}

// The credit create-payment will use: one that needs nothing by card
// first, then the teacher's own, then the closest fit, then the oldest.
function armusPickCreditForBooking(credits, teacherId, type, price, minutes = 50) {
  const rank = o => [
    o.topUp > 0 ? 1 : 0,
    o.credit.teacher_id === teacherId ? 0 : 1,
    o.topUp > 0 ? o.topUp : o.leftover,
    new Date(o.credit.created_at || 0).getTime(),
  ];
  const options = (credits || [])
    .map(c => armusCreditCoverage(c, teacherId, type, price, minutes))
    .filter(Boolean)
    .sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return 0;
    });
  return options[0] || null;
}

// A lesson's earnings become withdrawable this many days after it ends,
// so a no-show report or complaint can be settled before the money goes
// out. Withdrawals are checked by hand (migration_93.sql), so this is
// what dashboard.html offers and what admin.html shows as payable.
const ARMUS_PAYOUT_HOLD_DAYS = 7;

function armusPayoutReleaseAt(booking) {
  return new Date(armusLessonWindow(booking).end.getTime() + ARMUS_PAYOUT_HOLD_DAYS * 86_400_000);
}

// migration_112.sql: a lesson whose payment got a chargeback isn't paid
// out until the admin settles it (bookings.payout_hold)
function armusIsPayoutReleased(booking, now = new Date()) {
  if (booking.payoutHold) return false;
  return armusPayoutReleaseAt(booking) <= now;
}

// The commission tier a teacher's payout is computed at, by their total
// completed hours so far. Shared by dashboard.html (a teacher's own
// rate/earnings) and admin.html (the payout ledger across every
// teacher) - they used to each keep their own copy of these exact same
// tier boundaries and rates, which meant a future change to one could
// silently drift from the other and show a teacher a different rate
// than what they're actually paid. Returns tierIndex (0-4) rather than
// a translated label, so each caller keeps using its own existing i18n
// keys for the range text (teacherDash.commissionRange* /
// admin.hoursRange*) - only the numbers that actually determine money
// live here, once.
function armusCommissionForHours(hours) {
  if (hours < 100) return { rate: 30, tierIndex: 0 };
  if (hours < 200) return { rate: 28, tierIndex: 1 };
  if (hours < 300) return { rate: 25, tierIndex: 2 };
  if (hours < 500) return { rate: 20, tierIndex: 3 };
  return { rate: 15, tierIndex: 4 };
}

// Cancels a booking via the cancel-booking Edge Function (which also
// issues an iyzico refund when the canceller is eligible for one - see
// that function's file header for the exact policy). Returns
// { ok: true, refunded, refundEligible } on success, or
// { ok: false, error } on failure.
async function armusCancelBooking(bookingId) {

  const { data, error } = await armusSupabase.functions.invoke("cancel-booking", {
    body: { booking_id: bookingId },
  });

  if (error || !data || !data.ok) {
    // armusEdgeErrorMessage (auth.js, not loaded in the test vm - hence
    // the feature detect) unwraps error.context so the server's real
    // reason ("Bu dersin zamanı geçti, iptal edilemez." etc) reaches the
    // UI instead of every failure reading as the generic fallback.
    const serverMessage = typeof armusEdgeErrorMessage === "function"
      ? await armusEdgeErrorMessage(error)
      : null;
    return { ok: false, error: (data && data.error) || serverMessage || armusT("booking.cancelFailed", "Rezervasyon iptal edilemedi.") };
  }

  return { ok: true, refunded: data.refunded, refundEligible: data.refundEligible, lateCancel: !!data.lateCancel };
}

// ---- rescheduling (reschedule-booking Edge Function, migration_107.sql) ----
// Returns { ok: true, ...data } or { ok: false, error } - same shape as
// armusCancelBooking above.
async function armusInvokeReschedule(body, fallbackError) {
  const { data, error } = await armusSupabase.functions.invoke("reschedule-booking", { body });
  if (error || !data || !data.ok) {
    const serverMessage = typeof armusEdgeErrorMessage === "function"
      ? await armusEdgeErrorMessage(error)
      : null;
    return { ok: false, error: (data && data.error) || serverMessage || armusTranslateServerText(fallbackError) };
  }
  return { ok: true, ...data };
}

// { ok, applied } - applied: the lesson moved right away (student, 12+
// hours ahead); otherwise a request now waits for the other side
function armusRescheduleBooking(bookingId, newDate, newTime) {
  return armusInvokeReschedule(
    { action: "request", booking_id: bookingId, new_date: newDate, new_time: newTime },
    "Dersin saati değiştirilemedi.",
  );
}

function armusRespondReschedule(requestId, accept) {
  return armusInvokeReschedule({ action: "respond", request_id: requestId, accept: !!accept }, "İsteğe yanıt verilemedi.");
}

function armusWithdrawReschedule(requestId) {
  return armusInvokeReschedule({ action: "withdraw", request_id: requestId }, "İstek geri çekilemedi.");
}

// open requests on these bookings (RLS: only the lesson's own student,
// teacher or an admin ever gets rows back), keyed by booking id
async function armusGetPendingRescheduleRequests(bookingIds) {
  const ids = (bookingIds || []).filter(Boolean);
  if (!ids.length) return {};
  const { data, error } = await armusSupabase
    .from("reschedule_requests")
    .select("*")
    .in("booking_id", ids)
    .eq("status", "pending");
  if (error || !data) return {};
  return Object.fromEntries(data.map(r => [r.booking_id, {
    id: r.id,
    bookingId: r.booking_id,
    requestedBy: r.requested_by,
    newDate: r.new_date,
    newTime: r.new_time,
  }]));
}

// migration_112.sql's limits: a student can move one lesson at most 2
// times, a teacher can propose a new time at most 2 times per lesson.
const ARMUS_MAX_STUDENT_MOVES = 2;
const ARMUS_MAX_TEACHER_PROPOSALS = 2;

// { [bookingId]: { studentMoves, teacherProposals } }
async function armusGetRescheduleCounts(bookingIds) {
  const ids = (bookingIds || []).filter(Boolean);
  if (!ids.length) return {};
  const { data, error } = await armusSupabase
    .from("reschedule_requests")
    .select("booking_id, requested_by, status")
    .in("booking_id", ids);
  if (error || !data) return {};
  const counts = {};
  data.forEach(r => {
    const c = counts[r.booking_id] = counts[r.booking_id] || { studentMoves: 0, teacherProposals: 0 };
    if (r.requested_by === "student" && r.status === "accepted") c.studentMoves++;
    if (r.requested_by === "teacher") c.teacherProposals++;
  });
  return counts;
}

// Turkish GSM normalization: "+90 555 112 51 21", "905551125121",
// "0555 223 21 23" and bare "5551125121" are all the same number as far
// as the payer is concerned - they just type whatever their contacts app
// shows them. Returns the canonical "+90XXXXXXXXXX" iyzico's gsmNumber
// field actually expects (a bare "05552232123" sent as-is is what made
// format-valid inputs die at checkoutFormInitialize), or null when the
// digits can't be one Turkish mobile number. Landlines (area codes
// starting 2/3/4) are rejected on purpose - iyzico validates gsmNumber
// itself and would fail the whole payment later with a worse error.
// create-payment/index.ts mirrors this exact logic (Deno cannot import
// this browser file) - keep the two in sync.
function armusNormalizeTurkishPhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("90")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^5\d{9}$/.test(digits)) return null;
  return "+90" + digits;
}

// T.C. Kimlik No validity - the official MOD-10 scheme (nvi.gov.tr):
// 11 digits, the first never 0; the 10th digit is
// (7 * (sum of digits 1,3,5,7,9) - sum of digits 2,4,6,8) mod 10 and the
// 11th is (sum of the first 10) mod 10, which the algorithm also forces
// to be even. A format-only check (/^[1-9][0-9]{10}$/) accepted pure
// garbage like "11111111111" and sent it to iyzico as a real identity
// number. Lenient about surrounding formatting (spaces/dots) since that
// is how people transcribe it, strict about the checksums. The
// ((x % 10) + 10) % 10 dance matters: 7*odd - even goes negative when the
// even-position digits outweigh the odd ones (JS's % keeps the sign) and
// a raw -9 would wrongly fail against a real digit 1.
// create-payment/index.ts mirrors this exact logic - keep the two in sync.
function armusIsValidTurkishIdentityNumber(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!/^[1-9][0-9]{10}$/.test(digits)) return false;
  const d = digits.split("").map(Number);
  const oddSum = d[0] + d[2] + d[4] + d[6] + d[8];
  const evenSum = d[1] + d[3] + d[5] + d[7];
  if (d[9] !== (((oddSum * 7 - evenSum) % 10) + 10) % 10) return false;
  if (d[10] !== (oddSum + evenSum + d[9]) % 10) return false;
  return d[10] % 2 === 0;
}

const ARMUS_LESSON_MINUTES = 50;
// migration_137.sql: a trial can be 25 minutes, at half the price
const ARMUS_SHORT_TRIAL_MINUTES = 25;

// how long this booking runs - 25 for a short trial, otherwise 50
function armusLessonMinutes(booking) {
  return booking && Number(booking.durationMinutes) === ARMUS_SHORT_TRIAL_MINUTES ? ARMUS_SHORT_TRIAL_MINUTES : ARMUS_LESSON_MINUTES;
}

// a trial's price at that length: half the teacher's lesson price for 25
// minutes, in whole lira - create-payment works it out the same way
function armusTrialPrice(lessonPrice, durationMinutes) {
  return Number(durationMinutes) === ARMUS_SHORT_TRIAL_MINUTES ? Math.round(Number(lessonPrice) / 2) : Number(lessonPrice);
}

// Same idea as armusFormatLessonWhen, but for a slot that isn't a saved
// booking yet (booking.html's date/time picker and confirm screen) -
// dateKey/time are wall-clock in the TEACHER's own local time (however
// their calendar grid was set, migration_37.sql), teacherTimezone says
// which zone that is. Returns the same "HH:MM – HH:MM" shape
// armusFormatTimeRange does, but converted into the CURRENT VIEWER's own
// local time - without this, a student in a different timezone than the
// teacher sees raw teacher-local slot times with nothing marking them as
// such, easy to mistake for their own local time and show up at the
// wrong real moment.
function armusFormatSlotTimeRangeForViewer(dateKey, time, teacherTimezone, durationMinutes = ARMUS_LESSON_MINUTES) {
  const start = armusZonedTimeToUtc(dateKey, time, teacherTimezone);
  const end = new Date(start.getTime() + durationMinutes * 60000);
  const lang = (typeof armusGetLang === "function" && armusGetLang() === "en") ? "en-US" : "tr-TR";
  const startLabel = start.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  const endLabel = end.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
  return `${startLabel} – ${endLabel}`;
}

// Same idea as armusFormatSlotTimeRangeForViewer right above, but for the
// DATE label that sits next to it on booking.html's confirm/success
// screens - those used to pair this viewer-converted time with a DATE
// read straight off the teacher-local dateKey (armusFormatDateLabel),
// unconverted. For a teacher in a different timezone than the viewer,
// a slot near midnight could then show a date and a time that don't
// actually belong to the same real moment for the viewer - e.g. a slot
// that's 23:00 for the teacher but 09:00 the NEXT day for the viewer
// would show that later time next to the teacher's (earlier) date.
// Converts through the same real UTC instant as the time field, then
// reads the viewer's own local calendar date off that.
function armusFormatDateLabelForViewer(dateKey, time, teacherTimezone) {
  const start = armusZonedTimeToUtc(dateKey, time, teacherTimezone);
  const months = armusMonthNames();
  const days = armusDayNames();
  return (typeof armusGetLang === "function" && armusGetLang() === "en")
    ? `${months[start.getMonth()]} ${start.getDate()}, ${days[start.getDay()]}`
    : `${start.getDate()} ${months[start.getMonth()]}, ${days[start.getDay()]}`;
}

// The same moment's date and time on another zone's clock. A lesson keeps
// the zone it was booked in; a teacher's open hours are in the zone they're
// in now - to compare the two, one has to be moved.
function armusMoveToZone(dateKey, time, fromZone, toZone) {
  if (!toZone || fromZone === toZone) return { date: dateKey, time };
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: toZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(armusZonedTimeToUtc(dateKey, time, fromZone)).map(part => [part.type, part.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === "24" ? "00" : p.hour}:${p.minute}` };
}

// "10:00" -> "10:00 – 10:50"
function armusFormatTimeRange(startTime, durationMinutes = ARMUS_LESSON_MINUTES) {

  const [hours, minutes] = startTime.split(":").map(Number);
  const totalMinutes = hours * 60 + minutes + durationMinutes;

  const endHours = Math.floor(totalMinutes / 60) % 24;
  const endMinutes = totalMinutes % 60;

  const endTime =
    String(endHours).padStart(2, "0") + ":" + String(endMinutes).padStart(2, "0");

  return `${startTime} – ${endTime}`;
}

// A stable, hard-to-guess Jitsi Meet room name derived from the booking
// id - both participants compute the same name independently from the
// booking they can already (per RLS) see, no extra column needed.
function armusRoomNameForBooking(bookingId) {
  return "armus-lesson-" + String(bookingId).replace(/-/g, "");
}

// The lesson's start/end as real Date objects, and the ARMUS_JOIN_WINDOW
// join window around it - shared by class.html (does it show the call or
// a "too early/too late" screen) and my-lessons.html/dashboard.html (does
// the "Derse Katıl" button link out or show as disabled).
const ARMUS_JOIN_EARLY_MINUTES = 15;
const ARMUS_JOIN_LATE_GRACE_MINUTES = 15;

function armusLessonWindow(booking) {
  const start = armusZonedTimeToUtc(booking.date, booking.time, booking.teacherTimezone);
  const end = new Date(start.getTime() + armusLessonMinutes(booking) * 60000);
  const joinsFrom = new Date(start.getTime() - ARMUS_JOIN_EARLY_MINUTES * 60000);
  const joinsUntil = new Date(end.getTime() + ARMUS_JOIN_LATE_GRACE_MINUTES * 60000);
  return { start, end, joinsFrom, joinsUntil };
}

// Whether a slot that isn't booked yet (teacher-local dateKey/time, same
// as armusSlotsForDate) has already started. armusSlotsForDate only knows
// the teacher's weekly grid, so on "today" it still offered every slot
// that had already gone by - create-payment refuses those
// (lessonStart < now) with an error after the student had already filled
// in the payment form. The booking picker and teacher.html's calendar
// preview grey them out with this instead.
// noticeHours (migration_144.sql): the teacher's 12 or 24 hours - a slot
// inside it counts as gone too (create-payment refuses it the same way);
// the demo teachers have none.
function armusSlotHasStarted(dateKey, time, teacherTimezone, noticeHours = 0) {
  return armusZonedTimeToUtc(dateKey, time, teacherTimezone).getTime() <= Date.now() + (noticeHours || 0) * 3_600_000;
}

function armusCanJoinLessonNow(booking) {
  const { joinsFrom, joinsUntil } = armusLessonWindow(booking);
  const now = new Date();
  return now >= joinsFrom && now <= joinsUntil;
}

// Whether a cancel button should even be shown for this booking - not
// armusIsBookingPast (which only flips once the lesson has fully ENDED).
// cancel-booking (Edge Function) itself refuses the moment the lesson
// STARTS (`new Date() > lessonStart`), so for a confirmed booking's
// entire 50-minute run time, the old `!isCancelled && !armusIsBookingPast(booking)`
// check kept showing an enabled "Dersi İptal Et" button that was
// guaranteed to fail server-side with "Bu dersin zamanı geçti, iptal
// edilemez." - confusing for whoever clicked it mid-lesson. Mirrors the
// backend's own rule exactly, so the button only ever appears when
// cancelling could actually succeed.
function armusBookingCancellable(booking) {
  return booking.status !== "cancelled" && armusLessonWindow(booking).start > new Date();
}

// Preply's cancellation window: a student cancelling at least this many
// hours before the lesson gets it back as a lesson credit; inside it,
// nothing comes back. Mirrors cancel-booking's own FREE_CANCEL_HOURS -
// keep the two in sync.
const ARMUS_FREE_CANCEL_HOURS = 12;

function armusHoursUntilLesson(booking) {
  return (armusLessonWindow(booking).start - new Date()) / 3_600_000;
}

// A teacher can cancel at most this many of their own lessons per
// calendar month (in their own timezone) - migration_107.sql's
// bookings_enforce_teacher_cancel_limit trigger is the real gate; this
// only lets dashboard.html show what's left.
const ARMUS_TEACHER_MONTHLY_CANCEL_LIMIT = 3;

function armusTeacherCancelsThisMonth(bookings, timeZone) {
  const monthKey = d => new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || "Europe/Istanbul", year: "numeric", month: "2-digit",
  }).format(d);
  const current = monthKey(new Date());
  // migration_112.sql: one less than 12 hours before the lesson counts 2
  return (bookings || [])
    .filter(b => b.countsAsTeacherCancel && b.cancelledAt && monthKey(new Date(b.cancelledAt)) === current)
    .reduce((sum, b) => sum + (b.cancelWeight || 1), 0);
}

// "Cancelled and Paid" (migration_105.sql): the student cancelled a
// REGULAR lesson inside the 12-hour window, so the teacher is paid for
// the reserved time exactly as if it had happened - counted in their
// earnings (not their taught hours) by dashboard.html and admin.html.
// A late-cancelled trial isn't: its fee stays with ARMUS, same as any
// trial that never converted (armusTrialCountsAsEarned).
function armusIsPaidLateCancel(booking) {
  return booking.status === "cancelled" && booking.lateCancel === true && booking.type === "lesson";
}

// Minutes really taught, for the commission tier: a short trial counts 25
// (mobile/lib/earnings.ts counts the same).
function armusTaughtMinutes(bookings) {
  return (bookings || []).reduce((sum, b) => sum + armusLessonMinutes(b), 0);
}

// Every half-hour lesson start time in a day: "00:00", "00:30", ... "23:30".
// Shared by the availability grids (apply-teacher.html, dashboard.html)
// and the booking slot picker (booking.html) so they always agree on
// which start times exist.
function armusAllTimeSlots() {
  const slots = [];
  for (let h = 0; h < 24; h++) {
    for (const m of [0, 30]) {
      slots.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
    }
  }
  return slots;
}

function armusHashCode(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

// Every half-hour slot for one calendar date, each marked available or
// not for this teacher - shared by booking.html's picker and the
// calendar preview on teacher.html so they never disagree about which
// times are actually open.
//
// dayOfWeek: 0 (Sunday) - 6 (Saturday), i.e. Date.prototype.getDay().
// busyTimes: { date, time }[] - this teacher's already-taken slots (see
// armusGetTeacherBusyTimes) - a time already booked by anyone is never
// offered again, regardless of what the teacher's own weekly/per-date
// availability says about it. A plain armusMapBookingRow[] also works
// here (it carries the same date/time fields, plus a status this
// function skips cancelled rows on if present).
// lessonMinutes: how long the new lesson is (25 for a short trial).
function armusSlotsForDate(teacher, dateKey, dayOfWeek, busyTimes, lessonMinutes = ARMUS_LESSON_MINUTES) {

  const ALL_SLOTS = armusAllTimeSlots();

  // A lesson runs ARMUS_LESSON_MINUTES (50) on a 30-minute slot grid, so
  // a slot booked at, say, 10:00 (running until 10:50) genuinely
  // overlaps the 10:30 slot too (10:30-11:20) - it was only ever being
  // marked taken itself, by exact (date, time) match, leaving every
  // slot 30 minutes after an existing booking to show as "available"
  // even though booking it would double-book that half hour. Each side
  // counts with its own length: after a 25-minute trial at 10:00 the
  // 10:30 slot is free (sss.html says so), and a 25-minute trial fits at
  // 10:00 before a lesson at 10:30 - pure wall-clock slot
  // arithmetic, no timezone math needed for the same-day case. A slot
  // near midnight can also overlap the ADJACENT calendar date's slot
  // near the other end of the day, so busy times from the day before
  // and after are considered too.
  function minutesOf(time) {
    const [h, m] = time.split(":").map(Number);
    return h * 60 + m;
  }

  function shiftDateKey(key, deltaDays) {
    const d = new Date(key + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + deltaDays);
    return d.toISOString().slice(0, 10);
  }

  const prevDateKey = shiftDateKey(dateKey, -1);
  const nextDateKey = shiftDateKey(dateKey, 1);
  const DAY_MINUTES = 24 * 60;

  const busyMinutesByDate = new Map();
  (busyTimes || []).forEach(b => {
    if (b.status === "cancelled") return;
    if (b.date !== dateKey && b.date !== prevDateKey && b.date !== nextDateKey) return;
    if (!busyMinutesByDate.has(b.date)) busyMinutesByDate.set(b.date, []);
    busyMinutesByDate.get(b.date).push({ start: minutesOf(b.time), length: Number(b.minutes || b.durationMinutes) || ARMUS_LESSON_MINUTES });
  });

  function overlapsBusySlot(time) {
    const m = minutesOf(time);
    const hits = (key, shift) => (busyMinutesByDate.get(key) || []).some(b =>
      m < b.start + shift + b.length && b.start + shift < m + lessonMinutes);
    return hits(dateKey, 0) || hits(prevDateKey, -DAY_MINUTES) || hits(nextDateKey, DAY_MINUTES);
  }

  // the dashboard.html weekly timeline (a recurring day-of-week pattern,
  // not tied to a specific date) wins when the teacher has saved through
  // that editor at least once (the _set sentinel dashboard.html writes -
  // see its comment there for why key count alone can't tell "never
  // touched" apart from "intentionally cleared everything"); otherwise
  // fall back to their older weekly_availability pattern (set once during
  // the apply-teacher.html signup wizard), and finally to a deterministic
  // mock for demo teachers with neither.
  if (teacher.availabilityDates && teacher.availabilityDates._set === true) {
    const daySlots = teacher.availabilityDates[String(dayOfWeek)] || [];
    return ALL_SLOTS.map(time => ({ time, available: daySlots.includes(time) && !overlapsBusySlot(time) }));
  }

  if (teacher.weeklyAvailability) {
    const daySlots = teacher.weeklyAvailability[dayOfWeek] || [];
    return ALL_SLOTS.map(time => ({ time, available: daySlots.includes(time) && !overlapsBusySlot(time) }));
  }

  return ALL_SLOTS.map(time => {
    const n = armusHashCode(teacher.id + dateKey + time);
    return { time, available: n % 3 !== 0 && !overlapsBusySlot(time) };
  });
}
