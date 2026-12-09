// Regression tests for the pure booking/timezone/earnings logic in
// bookings.js (+ reviews.js's armusIsBookingPast, which depends on it).
// These guard exactly the bug classes that have actually shipped and been
// found in this codebase before: the toISOString()-vs-local-date
// timezone trap, teacher-vs-viewer timezone confusion, and commission-tier
// drift between dashboard.html and admin.html.
//
// Run: node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { loadScripts } = require("./helpers/load-scripts");

const ctx = loadScripts(["bookings.js", "reviews.js"]);

// Values returned from the vm sandbox belong to a different realm - their
// Array/Object wrappers aren't the host realm's, so assert.deepEqual
// (deepStrictEqual under node:assert/strict) reports "same structure but
// not reference-equal" even when the actual values match. Round-tripping
// through JSON rebuilds the value with host-realm Array/Object
// constructors; fine here since every value crossing this boundary in
// these tests is plain strings/numbers/booleans.
const plain = (value) => JSON.parse(JSON.stringify(value));

test("armusZonedTimeToUtc - Europe/Istanbul (fixed UTC+3, no DST)", () => {
  const result = ctx.armusZonedTimeToUtc("2026-06-15", "14:00", "Europe/Istanbul");
  assert.equal(result.toISOString(), "2026-06-15T11:00:00.000Z");
});

test("armusZonedTimeToUtc - America/New_York, correctly handles DST", () => {
  // EDT (summer, UTC-4)
  const summer = ctx.armusZonedTimeToUtc("2026-07-15", "14:00", "America/New_York");
  assert.equal(summer.toISOString(), "2026-07-15T18:00:00.000Z");
  // EST (winter, UTC-5) - same wall-clock time, different real offset
  const winter = ctx.armusZonedTimeToUtc("2026-01-15", "14:00", "America/New_York");
  assert.equal(winter.toISOString(), "2026-01-15T19:00:00.000Z");
});

test("armusZonedTimeToUtc - midnight wall time on a date boundary", () => {
  // teacher-local midnight in Istanbul on the 24th is still the 23rd in UTC
  const result = ctx.armusZonedTimeToUtc("2026-09-24", "00:00", "Europe/Istanbul");
  assert.equal(result.toISOString(), "2026-09-23T21:00:00.000Z");
});

test("armusFormatTimeRange - adds the lesson duration and pads/wraps correctly", () => {
  assert.equal(ctx.armusFormatTimeRange("10:00"), "10:00 – 10:50");
  assert.equal(ctx.armusFormatTimeRange("09:05"), "09:05 – 09:55");
  // wraps past midnight
  assert.equal(ctx.armusFormatTimeRange("23:40"), "23:40 – 00:30");
});

test("armusAllTimeSlots - 48 half-hour slots, first and last correct", () => {
  const slots = ctx.armusAllTimeSlots();
  assert.equal(slots.length, 48);
  assert.equal(slots[0], "00:00");
  assert.equal(slots[1], "00:30");
  assert.equal(slots[47], "23:30");
});

test("armusRoomNameForBooking - stable and strips dashes from the id", () => {
  const name = ctx.armusRoomNameForBooking("abc-123-def-456");
  assert.equal(name, "armus-lesson-abc123def456");
  // same id always produces the same room name
  assert.equal(ctx.armusRoomNameForBooking("abc-123-def-456"), name);
});

test("armusSlotsForDate - _set sentinel (new-style availability) takes precedence", () => {
  const teacher = {
    id: "t1",
    availabilityDates: { _set: true, "1": ["10:00", "10:30"] }, // Monday only
    weeklyAvailability: { 1: ["14:00"] }, // should be ignored - _set wins
  };
  const slots = ctx.armusSlotsForDate(teacher, "2026-09-28", 1, []); // a Monday
  const available = plain(slots.filter(s => s.available).map(s => s.time));
  assert.deepEqual(available, ["10:00", "10:30"]);
});

test("armusSlotsForDate - empty availabilityDates with _set:true means genuinely no slots, not a fallback", () => {
  // the whole point of the _set sentinel (dashboard.html): distinguishes
  // "teacher saved an empty calendar on purpose" from "never touched it"
  const teacher = {
    id: "t1",
    availabilityDates: { _set: true },
    weeklyAvailability: { 1: ["14:00"] }, // must NOT be used as a fallback here
  };
  const slots = ctx.armusSlotsForDate(teacher, "2026-09-28", 1, []);
  assert.equal(slots.some(s => s.available), false);
});

test("armusSlotsForDate - falls back to weeklyAvailability when availabilityDates was never set", () => {
  const teacher = { id: "t1", weeklyAvailability: { 2: ["09:00"] } }; // Tuesday
  const slots = ctx.armusSlotsForDate(teacher, "2026-09-29", 2, []);
  const available = plain(slots.filter(s => s.available).map(s => s.time));
  assert.deepEqual(available, ["09:00"]);
});

test("armusSlotsForDate - an already-booked (busy) time is never offered, even if the teacher's grid allows it", () => {
  const teacher = { id: "t1", weeklyAvailability: { 1: ["10:00", "11:00"] } };
  const busy = [{ date: "2026-09-28", time: "10:00" }];
  const slots = ctx.armusSlotsForDate(teacher, "2026-09-28", 1, busy);
  const available = plain(slots.filter(s => s.available).map(s => s.time));
  assert.deepEqual(available, ["11:00"]);
});

// a lesson runs 50 minutes on a 30-minute grid (migration_103.sql), so a
// 10:00 booking also rules out 09:30 and 10:30
test("armusSlotsForDate - slots overlapping a booked lesson are not offered", () => {
  const teacher = { id: "t1", weeklyAvailability: { 1: ["09:00", "09:30", "10:00", "10:30", "11:00"] } };
  const busy = [{ date: "2026-09-28", time: "10:00" }];
  const slots = ctx.armusSlotsForDate(teacher, "2026-09-28", 1, busy);
  const available = plain(slots.filter(s => s.available).map(s => s.time));
  assert.deepEqual(available, ["09:00", "11:00"]);
});

test("armusSlotsForDate - a cancelled busy row doesn't block the slot", () => {
  const teacher = { id: "t1", weeklyAvailability: { 1: ["10:00"] } };
  const busy = [{ date: "2026-09-28", time: "10:00", status: "cancelled" }];
  const slots = ctx.armusSlotsForDate(teacher, "2026-09-28", 1, busy);
  assert.equal(slots.find(s => s.time === "10:00").available, true);
});

test("armusTrialCountsAsEarned - a non-trial booking always counts", () => {
  const booking = { id: "b1", type: "lesson" };
  assert.equal(ctx.armusTrialCountsAsEarned(booking, [], []), true);
});

test("armusTrialCountsAsEarned - an unconverted trial (no real lesson, no credit) doesn't count yet", () => {
  const booking = { id: "b1", type: "trial", studentId: "s1", teacherId: "t1" };
  assert.equal(ctx.armusTrialCountsAsEarned(booking, [booking], []), false);
});

test("armusTrialCountsAsEarned - converts once the student books a real lesson with the same teacher", () => {
  const trial = { id: "b1", type: "trial", studentId: "s1", teacherId: "t1" };
  const realLesson = { id: "b2", type: "lesson", studentId: "s1", teacherId: "t1", status: "confirmed" };
  assert.equal(ctx.armusTrialCountsAsEarned(trial, [trial, realLesson], []), true);
});

test("armusTrialCountsAsEarned - only the earliest of several trials against the same teacher is ever credited", () => {
  const trial1 = { id: "b1", type: "trial", studentId: "s1", teacherId: "t1", createdAt: "2026-01-01T00:00:00Z" };
  const trial2 = { id: "b2", type: "trial", studentId: "s1", teacherId: "t1", createdAt: "2026-02-01T00:00:00Z" };
  const realLesson = { id: "b3", type: "lesson", studentId: "s1", teacherId: "t1", status: "confirmed" };
  const all = [trial1, trial2, realLesson];
  assert.equal(ctx.armusTrialCountsAsEarned(trial1, all, []), true, "the earliest trial should be credited");
  assert.equal(ctx.armusTrialCountsAsEarned(trial2, all, []), false, "a later duplicate trial should not double-count");
});

test("armusTrialCountsAsEarned - a cancelled first trial doesn't block a genuine later trial from being credited", () => {
  const cancelledTrial = { id: "b1", type: "trial", studentId: "s1", teacherId: "t1", createdAt: "2026-01-01T00:00:00Z", status: "cancelled" };
  const realTrial = { id: "b2", type: "trial", studentId: "s1", teacherId: "t1", createdAt: "2026-02-01T00:00:00Z", status: "confirmed" };
  const realLesson = { id: "b3", type: "lesson", studentId: "s1", teacherId: "t1", status: "confirmed" };
  const all = [cancelledTrial, realTrial, realLesson];
  assert.equal(ctx.armusTrialCountsAsEarned(realTrial, all, []), true, "the real (non-cancelled) trial should be credited");
});

test("armusCommissionForHours - every tier boundary", () => {
  const cases = [
    [0, 30, 0], [99.9, 30, 0],
    [100, 28, 1], [199.9, 28, 1],
    [200, 25, 2], [299.9, 25, 2],
    [300, 20, 3], [499.9, 20, 3],
    [500, 15, 4], [1000, 15, 4],
  ];
  for (const [hours, expectedRate, expectedTier] of cases) {
    const result = ctx.armusCommissionForHours(hours);
    assert.equal(result.rate, expectedRate, `rate at ${hours}h`);
    assert.equal(result.tierIndex, expectedTier, `tierIndex at ${hours}h`);
  }
});

test("armusIsBookingPast - a lesson far in the future is not past", () => {
  const future = { date: "2099-01-01", time: "10:00", teacherTimezone: "Europe/Istanbul" };
  assert.equal(ctx.armusIsBookingPast(future), false);
});

test("armusIsBookingPast - a lesson far in the past is past", () => {
  const past = { date: "2020-01-01", time: "10:00", teacherTimezone: "Europe/Istanbul" };
  assert.equal(ctx.armusIsBookingPast(past), true);
});

test("armusCanJoinLessonNow - true only inside the join window", () => {
  const now = new Date();
  const startInFive = new Date(now.getTime() + 5 * 60000);
  const dateStr = startInFive.toISOString().slice(0, 10);
  const timeStr = startInFive.toISOString().slice(11, 16);
  const soonBooking = { date: dateStr, time: timeStr, teacherTimezone: "UTC" };
  assert.equal(ctx.armusCanJoinLessonNow(soonBooking), true, "starts in 5 min, inside the 15-min early window");

  const farStart = new Date(now.getTime() + 60 * 60000);
  const farBooking = {
    date: farStart.toISOString().slice(0, 10),
    time: farStart.toISOString().slice(11, 16),
    teacherTimezone: "UTC",
  };
  assert.equal(ctx.armusCanJoinLessonNow(farBooking), false, "starts in 60 min, outside the join window");
});

// armusFormatSlotTimeRangeForViewer converts into the CURRENT VIEWER's own
// local time via toLocaleTimeString() with no explicit timeZone - which
// means it depends on the process's own local timezone. Spawn a fresh node
// process with an explicit TZ so the result is deterministic regardless of
// what machine runs this test suite.
test("armusFormatSlotTimeRangeForViewer - converts a teacher-local slot into the viewer's own timezone", () => {
  const fixture = path.join(__dirname, "fixtures", "format-slot-for-viewer.js");
  const run = (tz) => execFileSync(process.execPath, [fixture], {
    env: { ...process.env, TZ: tz },
    encoding: "utf8",
  }).trim();

  // teacher's slot is 14:00 Europe/Istanbul (UTC+3) = 11:00 UTC.
  // a viewer physically in Istanbul should just see it as 14:00.
  assert.equal(run("Europe/Istanbul"), "14:00 – 14:50");
  // a viewer in Honolulu (UTC-10, no DST) should see the same real instant
  // as 01:00 the same day (11:00 UTC - 10h).
  assert.equal(run("Pacific/Honolulu"), "01:00 – 01:50");
});

// ---- armusNormalizeTurkishPhone ----------------------------------------
// Every shape a payer actually types has to land on the one canonical
// "+90XXXXXXXXXX" iyzico's gsmNumber expects - a bare "05552232123" sent
// as-is is what made format-valid inputs die at checkoutFormInitialize.

test("armusNormalizeTurkishPhone - every common input shape canonicalizes", () => {
  assert.equal(ctx.armusNormalizeTurkishPhone("+90 555 112 51 21"), "+905551125121");
  assert.equal(ctx.armusNormalizeTurkishPhone("905551125121"), "+905551125121");
  assert.equal(ctx.armusNormalizeTurkishPhone("0555 223 21 23"), "+905552232123");
  assert.equal(ctx.armusNormalizeTurkishPhone("5551125121"), "+905551125121");
  // already canonical - idempotent
  assert.equal(ctx.armusNormalizeTurkishPhone("+905551125121"), "+905551125121");
});

test("armusNormalizeTurkishPhone - rejects non-mobile and broken input", () => {
  // landline area code - iyzico would fail the whole payment later anyway
  assert.equal(ctx.armusNormalizeTurkishPhone("0212 555 12 12"), null);
  assert.equal(ctx.armusNormalizeTurkishPhone("123"), null);
  assert.equal(ctx.armusNormalizeTurkishPhone(""), null);
  assert.equal(ctx.armusNormalizeTurkishPhone("not a phone"), null);
});

// ---- armusIsValidTurkishIdentityNumber ---------------------------------
// nvi.gov.tr MOD-10 scheme. Vectors are constructed from the algorithm
// itself (10th = (7*odd - even) mod 10, 11th = sum of first 10 mod 10).

test("armusIsValidTurkishIdentityNumber - accepts checksum-correct numbers", () => {
  // 10000000078: oddSum=1, evenSum=0 -> 10th=7; sum of first 10=8 -> 11th=8
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("10000000078"), true);
  // 55511251274: oddSum=18, evenSum=9 -> 10th=(126-9)%10=7; sum=34 -> 11th=4
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("555 112 512 74"), true);
  // 18080808058: oddSum=1, evenSum=32 -> 7*1-32=-25 -> ((-25%10)+10)%10=5;
  // sum=38 -> 11th=8. Guards the negative-modulo quirk: a raw -25 % 10
  // in JS is -5, which would wrongly reject this real-shaped number.
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("18080808058"), true);
});

test("armusIsValidTurkishIdentityNumber - rejects format-only fakes", () => {
  // passed the old /^[1-9][0-9]{10}$/ check and went to iyzico as-is
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("11111111111"), false);
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("12345678901"), false);
  // leading zero / wrong length / non-numeric
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("01000000078"), false);
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("1000000007"), false);
  assert.equal(ctx.armusIsValidTurkishIdentityNumber("100000000789"), false);
  assert.equal(ctx.armusIsValidTurkishIdentityNumber(""), false);
});

// ---- migration_110.sql: one trial per teacher, what a credit is worth,
// the 7-day payout hold. create-payment mirrors armusCreditCoverage /
// armusPickCreditForBooking - these pin the shared rules.

test("armusHasTakenTrialWith - a trial counts unless cancelled with nothing lost", () => {
  const t = "teacher-1";
  assert.equal(ctx.armusHasTakenTrialWith([], t), false);
  assert.equal(ctx.armusHasTakenTrialWith([{ teacherId: t, type: "trial", status: "confirmed" }], t), true);
  assert.equal(ctx.armusHasTakenTrialWith([{ teacherId: t, type: "trial", status: "cancelled", lateCancel: false }], t), false);
  assert.equal(ctx.armusHasTakenTrialWith([{ teacherId: t, type: "trial", status: "cancelled", lateCancel: true }], t), true);
  assert.equal(ctx.armusHasTakenTrialWith([{ teacherId: t, type: "lesson", status: "confirmed" }], t), false);
  assert.equal(ctx.armusHasTakenTrialWith([{ teacherId: "other", type: "trial", status: "confirmed" }], t), false);
});

test("armusCreditCoverage - own teacher: any lesson, at the price paid for it", () => {
  const c = { teacher_id: "A", value: 250 };
  assert.deepEqual(plain(ctx.armusCreditCoverage(c, "A", "lesson", 300)), { credit: c, bookingPrice: 250, topUp: 0, leftover: 0 });
  assert.equal(ctx.armusCreditCoverage(c, "A", "trial", 300).topUp, 0);
});

test("armusCreditCoverage - another teacher: trial only, worth its value", () => {
  const c = { teacher_id: "A", value: 300 };
  assert.equal(ctx.armusCreditCoverage(c, "B", "lesson", 900), null);
  const dearer = ctx.armusCreditCoverage(c, "B", "trial", 900);
  assert.equal(dearer.topUp, 600);
  assert.equal(dearer.bookingPrice, 900);
  const cheaper = ctx.armusCreditCoverage({ teacher_id: "A", value: 1000 }, "B", "trial", 900);
  assert.equal(cheaper.topUp, 0);
  assert.equal(cheaper.leftover, 100);
  assert.equal(cheaper.bookingPrice, 900);
  // under ₺1 of difference isn't worth a card payment
  assert.equal(ctx.armusCreditCoverage({ teacher_id: "A", value: 899.5 }, "B", "trial", 900).topUp, 0);
});

test("armusCreditCoverage - a moved package lesson follows its value with the new teacher", () => {
  const moved = { teacher_id: "B", value: 300, transferred_at: "2026-10-20T00:00:00Z" };
  assert.equal(ctx.armusCreditCoverage(moved, "B", "lesson", 900).topUp, 600);
  assert.equal(ctx.armusCreditCoverage(moved, "B", "lesson", 250).leftover, 50);
});

test("armusCreditCoverage - an older credit with no value covers in full", () => {
  const old = { teacher_id: "A", value: null };
  assert.deepEqual(plain(ctx.armusCreditCoverage(old, "B", "trial", 900)), { credit: old, bookingPrice: 900, topUp: 0, leftover: 0 });
});

test("armusPickCreditForBooking - nothing by card first, then own teacher, then closest fit", () => {
  const credits = [
    { id: "a", teacher_id: "A", value: 500, created_at: "2026-10-01" },
    { id: "c", teacher_id: "C", value: 1000, created_at: "2026-10-02" },
    { id: "d", teacher_id: "D", value: 950, created_at: "2026-10-03" },
  ];
  assert.equal(ctx.armusPickCreditForBooking(credits, "B", "trial", 900).credit.id, "d");
  const short = [
    { id: "a", teacher_id: "A", value: 500, created_at: "2026-10-01" },
    { id: "c", teacher_id: "C", value: 700, created_at: "2026-10-02" },
  ];
  const pick = ctx.armusPickCreditForBooking(short, "B", "trial", 900);
  assert.equal(pick.credit.id, "c");
  assert.equal(pick.topUp, 200);
  const own = [...credits, { id: "b", teacher_id: "B", value: 900, created_at: "2026-10-05" }];
  assert.equal(ctx.armusPickCreditForBooking(own, "B", "lesson", 900).credit.id, "b");
  assert.equal(ctx.armusPickCreditForBooking(credits, "B", "lesson", 900), null);
});

test("armusIsPayoutReleased - 7 days after the lesson ends", () => {
  const booking = { date: "2026-10-01", time: "10:00", teacherTimezone: "Europe/Istanbul" };
  // 10:00 Istanbul = 07:00Z, ends 07:50Z, released 7 days later
  assert.equal(ctx.armusPayoutReleaseAt(booking).toISOString(), "2026-10-08T07:50:00.000Z");
  assert.equal(ctx.armusIsPayoutReleased(booking, new Date("2026-10-08T07:49:00Z")), false);
  assert.equal(ctx.armusIsPayoutReleased(booking, new Date("2026-10-08T07:50:00Z")), true);
});

test("armusTrialCountsAsEarned - a package counts as conversion, a slot-taken credit or a refunded package doesn't", () => {
  const trial = { id: "t1", type: "trial", studentId: "s", teacherId: "A", status: "confirmed", createdAt: "2026-10-01" };
  const all = [trial];
  assert.equal(ctx.armusTrialCountsAsEarned(trial, all, [{ student_id: "s", teacher_id: "A", source: "package", status: "available" }]), true);
  assert.equal(ctx.armusTrialCountsAsEarned(trial, all, [{ student_id: "s", teacher_id: "A", source: "payment_issue", status: "available" }]), false);
  assert.equal(ctx.armusTrialCountsAsEarned(trial, all, [{ student_id: "s", teacher_id: "A", source: "package", status: "refunded" }]), false);
  // older rows without a source: "no source booking" still means a package
  assert.equal(ctx.armusTrialCountsAsEarned(trial, all, [{ student_id: "s", teacher_id: "A", source_booking_id: null }]), true);
});

// migration_137.sql: a trial can be 25 minutes, at half the price
test("armusLessonMinutes - 25 only for a short trial, 50 otherwise", () => {
  assert.equal(ctx.armusLessonMinutes({ durationMinutes: 25 }), 25);
  assert.equal(ctx.armusLessonMinutes({ durationMinutes: 50 }), 50);
  assert.equal(ctx.armusLessonMinutes({}), 50);
  assert.equal(ctx.armusLessonMinutes(null), 50);
});

test("armusTrialPrice - half the lesson price for 25 minutes, in whole lira", () => {
  assert.equal(ctx.armusTrialPrice(800, 25), 400);
  assert.equal(ctx.armusTrialPrice(455, 25), 228);
  assert.equal(ctx.armusTrialPrice(800, 50), 800);
  assert.equal(ctx.armusTrialPrice("650", 25), 325);
});

test("armusLessonWindow / armusFormatLessonWhen - a 25-minute trial ends 25 minutes in", () => {
  const short = { date: "2026-06-15", time: "14:00", teacherTimezone: "Europe/Istanbul", durationMinutes: 25 };
  const long = { ...short, durationMinutes: 50 };
  const w = ctx.armusLessonWindow(short);
  assert.equal(w.end.getTime() - w.start.getTime(), 25 * 60000);
  assert.equal(ctx.armusLessonWindow(long).end.getTime() - ctx.armusLessonWindow(long).start.getTime(), 50 * 60000);
  // started 30 minutes ago (the vm has its own clock, so a real "now"):
  // a 25-minute trial is over, a 50-minute lesson isn't yet
  const startedAt = new Date(Date.now() - 30 * 60000);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(startedAt).map(p => [p.type, p.value]));
  const recent = { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, teacherTimezone: "Europe/Istanbul" };
  assert.equal(ctx.armusIsBookingPast({ ...recent, durationMinutes: 25 }), true);
  assert.equal(ctx.armusIsBookingPast({ ...recent, durationMinutes: 50 }), false);
});

test("armusMapBookingRow - reads duration_minutes, anything but 25 is 50", () => {
  assert.equal(ctx.armusMapBookingRow({ duration_minutes: 25 }).durationMinutes, 25);
  assert.equal(ctx.armusMapBookingRow({ duration_minutes: 50 }).durationMinutes, 50);
  assert.equal(ctx.armusMapBookingRow({}).durationMinutes, 50);
});

// migration_140.sql: the lesson rules at the lesson's own length - a
// 50-minute lesson keeps the numbers it always had, a 25-minute trial gets
// half of them (attendance.js, mirrored by the app's lib/attendance.ts)
test("armusAttendanceLimits - 50-minute lesson unchanged, 25-minute trial at half", () => {
  const att = loadScripts(["bookings.js", "attendance.js"]);
  assert.deepEqual(plain(att.armusAttendanceLimits({ durationMinutes: 50 })), { lesson: 50, noShowGrace: 10, lateWarning: 15, techRefundBelow: 25 });
  assert.deepEqual(plain(att.armusAttendanceLimits({ durationMinutes: 25 })), { lesson: 25, noShowGrace: 5, lateWarning: 7, techRefundBelow: 13 });
  // a booking from before migration_137.sql has no length: 50
  assert.deepEqual(plain(att.armusAttendanceLimits({})), { lesson: 50, noShowGrace: 10, lateWarning: 15, techRefundBelow: 25 });
});

// a daylight-saving change day: the offset has to be read at the real
// instant, not at the naive guess (every copy of this conversion - edge
// functions, the app - does it the same way)
test("armusZonedTimeToUtc - correct on daylight-saving change days", () => {
  assert.equal(ctx.armusZonedTimeToUtc("2027-03-28", "01:30", "Europe/Berlin").toISOString(), "2027-03-28T00:30:00.000Z");
  assert.equal(ctx.armusZonedTimeToUtc("2027-03-28", "03:30", "Europe/Berlin").toISOString(), "2027-03-28T01:30:00.000Z");
  assert.equal(ctx.armusZonedTimeToUtc("2027-03-14", "04:00", "America/New_York").toISOString(), "2027-03-14T08:00:00.000Z");
  assert.equal(ctx.armusZonedTimeToUtc("2027-11-07", "12:00", "America/New_York").toISOString(), "2027-11-07T17:00:00.000Z");
});

// migration_142.sql: a credit paid for a 25-minute trial doesn't pay for a
// whole 50-minute lesson with that teacher - only what it's worth
test("armusCreditCoverage - a 25-minute trial's credit tops up for a 50-minute lesson", () => {
  const short = { teacher_id: "A", value: 400, duration_minutes: 25, transferred_at: null };
  assert.deepEqual(plain(ctx.armusCreditCoverage(short, "A", "lesson", 800, 50)), { credit: short, bookingPrice: 800, topUp: 400, leftover: 0 });
  // another 25-minute trial with the same teacher: covered as before
  assert.deepEqual(plain(ctx.armusCreditCoverage(short, "A", "trial", 400, 25)), { credit: short, bookingPrice: 400, topUp: 0, leftover: 0 });
  // a normal (50-minute) credit is unchanged
  const full = { teacher_id: "A", value: 700, duration_minutes: 50, transferred_at: null };
  assert.deepEqual(plain(ctx.armusCreditCoverage(full, "A", "lesson", 800, 50)), { credit: full, bookingPrice: 700, topUp: 0, leftover: 0 });
});
