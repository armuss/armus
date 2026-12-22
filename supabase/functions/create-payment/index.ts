// ARMUS - starts an iyzico Checkout Form payment for a booking OR a
// lesson package, first checking (bookings only) whether an available
// lesson credit (see migration_28.sql, granted by cancel-booking) covers
// it for free.
//
// Called from booking.html (armusSupabase.functions.invoke("create-payment", ...))
// right when the student clicks "Onayla", or from the app's package-offer
// screen after a trial lesson. Three outcomes for a booking:
//   - an available credit covers this booking (pickCreditForBooking -
//     same teacher as the credit, or a trial with anyone; migration_110.sql
//     adds what the credit is worth): the booking is created directly,
//     right here, with no iyzico step at all and no charge - response is
//     { bookedDirectly: true, creditApplied: true }
//   - a credit covers part of it (a trial with a teacher dearer than the
//     credit is worth): the difference goes to the card, the credit is
//     held ('reserved') until payment-callback settles it
//   - no matching credit: unchanged, full price charged to the card
// One trial per teacher (migration_110.sql): a second one is refused up
// front with { trialAlreadyTaken: true } so booking.html can offer a
// regular lesson instead.
// Either way nothing is written to the real "bookings" table for a card
// payment - a pending_payments row is created instead, and the booking
// itself is only created by payment-callback once iyzico confirms the
// charge actually succeeded. This is what stops a student from getting a
// lesson slot without paying (or a slot being held forever for a payment
// that never completes). A credit-covered booking deliberately gets no
// pending_payments row at all - that's what stops a student from farming
// free lessons by cancelling a credit-covered booking to get another
// credit (cancel-booking only grants one when there's a real payment on
// file for the booking being cancelled).
//
// migration_112.sql: a card payment needs the student's consent that the
// right of withdrawal ends once a lesson starts (body.withdrawalConsent,
// stored as pending_payments.withdrawal_consent_at); the buyer's IP is
// stored for fraud checks. A banned or locked (chargeback) account can't
// book or pay at all, nor can a student with the teacher who blocked them
// (refused before any charge, { blocked: true }).
//
// type: "package" (migration_29.sql) always goes to card - it's what a
// student buys after a trial to lock in weekly lessons with that same
// teacher. It's a single charge, not a real recurring subscription (no
// iyzico subscription API involved); payment-callback grants `quantity`
// lesson_credits for that teacher once the charge succeeds, consumed by
// this same function's credit-check above on each future booking.
//
// Deploy: Supabase Dashboard -> Edge Functions -> Create a new function,
// name it "create-payment", paste this file in, Deploy.
//
// Needs these secrets set (Edge Functions -> Manage secrets):
//   IYZICO_API_KEY, IYZICO_SECRET_KEY
// Optional:
//   IYZICO_BASE_URL (defaults to the iyzico sandbox - switch to
//     https://api.iyzipay.com once you have a real production merchant
//     account and want to take real payments)
// SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are
// already injected automatically into every Edge Function - no need to
// set those yourself.
//
// Also uses SITE_URL, RESEND_API_KEY, EMAIL_FROM (same as payment-callback)
// to send a booking-confirmed email to both participants when a lesson
// credit covers a booking outright (no iyzico step, so payment-callback
// never runs for this path - this is the only place that booking's
// confirmation email can be sent from).

import Iyzipay from "npm:iyzipay@^2.0.0";
import { createClient } from "npm:@supabase/supabase-js@2";

const iyzipay = new Iyzipay({
  apiKey: Deno.env.get("IYZICO_API_KEY") ?? "",
  secretKey: Deno.env.get("IYZICO_SECRET_KEY") ?? "",
  uri: Deno.env.get("IYZICO_BASE_URL") ?? "https://sandbox-api.iyzipay.com",
});

const SITE_URL = (Deno.env.get("SITE_URL") ?? "https://armus.com.tr").replace(/\/$/, "");
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("EMAIL_FROM") ?? "ARMUS <onboarding@resend.dev>";

const DAY_NAMES = ["Paz", "Pzt", "Sal", "Çar", "Per", "Cum", "Cmt"];
const MONTH_NAMES = [
  "Oca", "Şub", "Mar", "Nis", "May", "Haz",
  "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara",
];
const EN_WEEKDAY_ORDER = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// profiles.timezone is whatever the browser (or a hand-made request) saved:
// a name Intl doesn't know used to throw here and stop every email after it
function safeZone(zone: unknown): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: String(zone || "Europe/Istanbul") });
    return String(zone || "Europe/Istanbul");
  } catch {
    return "Europe/Istanbul";
  }
}

function formatDateTimeLabel(lessonInstant: Date, recipientTimezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: safeZone(recipientTimezone),
      hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", weekday: "short",
    }).formatToParts(lessonInstant).map((p) => [p.type, p.value]),
  );
  const dayIndex = EN_WEEKDAY_ORDER.indexOf(parts.weekday);
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return `${Number(parts.day)} ${MONTH_NAMES[Number(parts.month) - 1]} ${DAY_NAMES[dayIndex] ?? ""}, ${hour}:${parts.minute}`;
}

function escapeHtml(str: string) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// A teacher's full real name is never shown to a student anywhere -
// only "Ahmet Y." (see auth.js armusShortDisplayName) - so a student
// can't take that name off ARMUS and look the teacher up elsewhere,
// bypassing the platform. Same policy here for the emails this function
// sends the student; never applied to a student's own name shown to
// their teacher.
function shortDisplayName(fullName: string) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "Öğretmen";
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

function bookingConfirmedEmailHtml(recipientName: string, otherName: string, whenLabel: string, typeLabel: string, joinUrl: string) {
  return `
  <div style="background:#0d0d0f;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:440px;margin:0 auto;background:#1a1712;border:1px solid #2e2a22;border-radius:16px;padding:32px;text-align:center;">
      <div style="font-size:22px;font-weight:800;letter-spacing:-1px;background:linear-gradient(90deg,#e8c777,#b8860b);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:24px;">ARMUS</div>
      <p style="color:#f4f4f2;font-size:14px;margin:0 0 6px;">Merhaba ${escapeHtml(recipientName)},</p>
      <p style="color:#a3a3a6;font-size:13px;line-height:1.6;margin:0 0 22px;">
        <strong style="color:#f4f4f2;">${escapeHtml(otherName)}</strong> ile ${escapeHtml(typeLabel)}in onaylandı:<br>
        <strong style="color:#e8c777;">${whenLabel}</strong>
      </p>
      <a href="${joinUrl}" style="display:inline-block;background:linear-gradient(90deg,#e8c777,#b8860b);color:#1c1c1e;font-size:14px;font-weight:700;padding:13px 26px;border-radius:12px;text-decoration:none;">Derslerimi Gör</a>
      <p style="color:#66666a;font-size:11px;margin:26px 0 0;">Ders saatine kadar hazır olman gerekmez, bağlantı ders başladığında açılacak.</p>
    </div>
  </div>`;
}

async function sendEmail(to: string, subject: string, html: string) {
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM_EMAIL, to, subject, html }),
    });
    if (!resp.ok) console.error("resend send failed", to, await resp.text());
  } catch (err) {
    console.error("resend send threw", to, err);
  }
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// mirrors bookings.js's armusNormalizeTurkishPhone - keep the two in sync.
// "+90 555 112 51 21", "905551125121", "0555 223 21 23" and bare
// "5551125121" are all the same number as far as the payer is concerned;
// canonicalize to the "+90XXXXXXXXXX" iyzico's gsmNumber field actually
// expects (a bare "05552232123" sent as-is made format-valid inputs die
// at checkoutFormInitialize). Landlines (area codes starting 2/3/4) are
// rejected on purpose - iyzico validates gsmNumber itself and would fail
// the whole payment later with a worse error.
function normalizeTurkishGsm(value: unknown): string | null {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("90")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^5\d{9}$/.test(digits)) return null;
  return "+90" + digits;
}

// mirrors bookings.js's armusIsValidTurkishIdentityNumber - keep the two
// in sync. T.C. Kimlik No's official MOD-10 scheme (nvi.gov.tr): 11
// digits, the first never 0; the 10th digit is (7 * (sum of digits
// 1,3,5,7,9) - sum of digits 2,4,6,8) mod 10 and the 11th is (sum of the
// first 10) mod 10, which the algorithm also forces to be even. The old
// format-only check here accepted pure garbage like "11111111111" and
// sent it to iyzico as a real identity number. The ((x % 10) + 10) % 10
// dance matters: 7*odd - even goes negative when the even-position
// digits outweigh the odd ones (JS's % keeps the sign) and a raw -9
// would wrongly fail against a real digit 1.
function isValidTurkishIdentityNumber(value: unknown): boolean {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!/^[1-9][0-9]{10}$/.test(digits)) return false;
  const d = digits.split("").map(Number);
  const oddSum = d[0] + d[2] + d[4] + d[6] + d[8];
  const evenSum = d[1] + d[3] + d[5] + d[7];
  if (d[9] !== (((oddSum * 7 - evenSum) % 10) + 10) % 10) return false;
  if (d[10] !== (oddSum + evenSum + d[9]) % 10) return false;
  return d[10] % 2 === 0;
}

// mirrors cancel-booking/index.ts's armusZonedTimeToUtc - date/time here
// are plain wall-clock strings with no zone of their own; this turns them
// into the real UTC instant so "is this slot in the past" is checked
// against the actual lesson time, not a UTC misreading of it.
function zonedTimeToUtc(dateStr: string, timeStr: string, timeZone: string): Date {
  const guess = new Date(`${dateStr}T${timeStr}:00Z`);
  // the zone's UTC offset (ms) at one instant
  const offsetAt = (instant: Date) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: safeZone(timeZone),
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

// booking.html only ever offers slots on the half-hour (bookings.js's
// armusAllTimeSlots) - reject anything else outright rather than trying
// to look it up in a teacher's grid.
function isHalfHourSlot(timeStr: string) {
  return /^([01][0-9]|2[0-3]):(00|30)$/.test(timeStr);
}

// mirrors bookings.js's armusSlotsForDate: a teacher's per-date grid
// (availability_dates, keyed by day-of-week string) wins only once the
// teacher has saved through dashboard.html's editor at least once (the
// _set sentinel it writes), otherwise their older weekly_availability
// array (indexed by day-of-week number). A teacher with neither set has
// never declared any working hours at all, so nothing is bookable.
//
// This used to decide on Object.keys(availability_dates).length instead
// of _set - the exact rule #202 replaced everywhere else (the picker,
// dashboard.html, mobile) but missed here. availability_dates briefly
// had a real-date-keyed shape before migration_19.sql (never
// backfilled), so a teacher set up back then still has a nonempty
// object with no _set and no "0".."6" keys: the picker correctly fell
// back to weekly_availability and showed real open slots, while this
// treated the stale object as authoritative, found no day-of-week key,
// and rejected every single booking for that teacher with "Öğretmen bu
// saatte müsait değil".
function isSlotInTeacherAvailability(
  weeklyAvailability: unknown,
  availabilityDates: unknown,
  dayOfWeek: number,
  time: string,
): boolean {
  if (
    availabilityDates && typeof availabilityDates === "object" &&
    (availabilityDates as Record<string, unknown>)._set === true
  ) {
    const daySlots = (availabilityDates as Record<string, unknown>)[String(dayOfWeek)];
    return Array.isArray(daySlots) && daySlots.includes(time);
  }
  if (Array.isArray(weeklyAvailability)) {
    const daySlots = weeklyAvailability[dayOfWeek];
    return Array.isArray(daySlots) && daySlots.includes(time);
  }
  return false;
}

// Demo teachers (teachers-data.js) have no profiles row, so they have no
// weekly_availability/availability_dates to check above - bookings.js's
// armusSlotsForDate falls back, for exactly this case, to a deterministic
// per-slot mock (hash of teacher id + date + time, 2 of every 3 slots
// shown as available) so booking.html's picker still shows something.
// That mock was never mirrored here, so a demo-teacher booking skipped
// slot validation entirely - this function is reachable directly
// (armusSupabase.functions.invoke) with any date/time at all, so anyone
// could pay for a demo-teacher slot the picker itself marked as closed.
// Mirrors bookings.js's armusHashCode exactly - keep the two in sync.
function armusHashCode(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function isDemoSlotAvailable(teacherId: string, dateKey: string, time: string): boolean {
  return armusHashCode(teacherId + dateKey + time) % 3 !== 0;
}

// migration_110.sql: what one lesson credit covers. Mirrors bookings.js's
// armusCreditCoverage/armusPickCreditForBooking exactly - keep them in
// sync (booking.html shows what those say, this decides).
//   - its own teacher: any lesson, at the price paid for it (value)
//   - another teacher: a trial only, worth `value` - a dearer trial needs
//     the difference by card (topUp), a cheaper one leaves the rest unused
//   - moved over from a stranded package (transferred_at): worth `value`
//     with its new teacher, for any lesson
//   - value null (older credits that couldn't be matched to a payment):
//     covers the lesson in full
// how far ahead a lesson can be booked - the same as moving one
// (reschedule-booking's MAX_DAYS_AHEAD)
const MAX_DAYS_AHEAD = 60;

const MIN_TOPUP = 1;

type CreditCoverage = { credit: any; bookingPrice: number; topUp: number; leftover: number };

function creditCoverage(credit: any, teacherId: string, type: string, price: number, minutes = 50): CreditCoverage | null {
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
  if (topUp >= MIN_TOPUP) return { credit, bookingPrice: price, topUp, leftover: 0 };
  return { credit, bookingPrice: price, topUp: 0, leftover: Math.max(0, Math.round((value - price) * 100) / 100) };
}

// one that needs nothing by card first, then the teacher's own, then the
// closest fit, then the oldest
function pickCreditForBooking(credits: any[], teacherId: string, type: string, price: number, minutes = 50): CreditCoverage | null {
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
      const ra = rank(a), rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return 0;
    });
  return options[0] || null;
}

const TRIAL_TAKEN_ERROR = "Bu öğretmenle daha önce deneme dersi aldın. Aynı öğretmenle normal ders rezerve edebilirsin.";

const ACCOUNT_LOCKED_ERROR = "Hesabın şu anda inceleme nedeniyle kilitli, bu yüzden ders alamazsın. Bilgi için destek ekibimize yazabilirsin.";

// the wording mesajlar.html and the app already show a blocked student
const BLOCKED_ERROR = "Bu öğretmen seni engelledi. Artık ona mesaj gönderemez ya da onunla yeni bir ders rezervasyonu yapamazsın.";

// bookings_enforce_teacher_block: AR008 since migration_123.sql, before
// that a plain exception with this message
function isTeacherBlockError(error: any) {
  return error?.code === "AR008" || String(error?.message || "").includes("teacher_blocked_student");
}

// the last x-forwarded-for entry - the one our own edge network appended
// (the first is whatever the caller sent; see the buyer.ip note below)
function trustedClientIp(req: Request) {
  return req.headers.get("x-forwarded-for")?.split(",").pop()?.trim() || null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return jsonResponse({ error: "Giriş yapmalısın." }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );

    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return jsonResponse({ error: "Giriş yapmalısın." }, 401);

    const { data: profile } = await supabase
      .from("profiles")
      .select("name, email, city, timezone, is_banned, account_locked, role, email_verified, created_at")
      .eq("id", user.id)
      .single();

    if (!profile) return jsonResponse({ error: "Profil bulunamadı." }, 400);
    // the booking screens already hide checkout for these (auth.js /
    // mobile lib/auth.tsx, booking/[id].tsx) - the function didn't check
    // either itself: lessons are booked from a student account, and an
    // account from 2026-09-29 on confirms its email first
    if (profile.role === "teacher") {
      return jsonResponse({ error: "Ders almak için öğrenci hesabıyla giriş yapmalısın." }, 403);
    }
    if (!profile.email_verified && new Date(profile.created_at || 0).getTime() >= Date.parse("2026-09-29T00:00:00Z")) {
      return jsonResponse({ error: "Önce e-posta adresini doğrulaman gerekiyor.", emailNotVerified: true }, 403);
    }
    if (profile.is_banned) {
      return jsonResponse({ error: "Hesabın kapatıldığı için ders alamazsın." }, 403);
    }
    if (profile.account_locked) {
      return jsonResponse({ error: ACCOUNT_LOCKED_ERROR, accountLocked: true }, 403);
    }

    const body = await req.json().catch(() => ({}));
    let { teacherId, teacherName } = body;
    const { type, date, time, phone, identityNumber, quantity } = body;
    const withdrawalConsent = body.withdrawalConsent === true;
    // migration_137.sql: a trial can be 25 minutes, at half the price -
    // everything else (a regular lesson, a package) is 50
    const durationMinutes = type === "trial" && Number(body.duration) === 25 ? 25 : 50;
    // only a short trial writes the new column, so a normal booking works
    // the same whether migration_137.sql has been run yet or not
    const durationField = durationMinutes === 25 ? { duration_minutes: 25 } : {};

    if (type !== "trial" && type !== "lesson" && type !== "package") {
      return jsonResponse({ error: "Geçersiz ders tipi." }, 400);
    }
    if (!teacherId || typeof teacherId !== "string" || !teacherName) {
      return jsonResponse({ error: "Eksik bilgi." }, 400);
    }
    // a teacher paying for lessons with themselves: the "lessons" would
    // count as taught hours and move them to a lower commission tier
    if (String(teacherId) === user.id) {
      return jsonResponse({ error: "Kendinle ders rezervasyonu yapamazsın." }, 400);
    }
    if (type !== "package" && (!date || !time)) {
      return jsonResponse({ error: "Eksik rezervasyon bilgisi." }, 400);
    }
    if (type !== "package" && !isHalfHourSlot(String(time))) {
      return jsonResponse({ error: "Geçersiz ders saati." }, 400);
    }

    const numericQuantity = Number(quantity);
    // 200 is far above any real package the UI ever offers (mobile's own
    // package screen tops out at 5 lessons/week x 4 weeks = 20) - just a
    // ceiling against an arbitrary quantity being sent directly to this
    // function, which would otherwise multiply straight into `numericPrice`
    // below with nothing else bounding it.
    if (type === "package" && (!Number.isInteger(numericQuantity) || numericQuantity <= 0 || numericQuantity > 200)) {
      return jsonResponse({ error: "Geçersiz ders sayısı." }, 400);
    }

    // service-role: pending_payments has no client-facing RLS policies at
    // all (see migration_22.sql) - only this trusted server context ever
    // writes to it
    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Nothing was stopping one logged-in account from scripting this
    // endpoint hundreds of times a minute - each call either writes a
    // pending_payments row and hits iyzico's own checkoutFormInitialize
    // API, or (credit-covered) writes a real booking. At volume that's
    // unbounded pending_payments growth and enough traffic to iyzico's
    // API to risk a newly-live merchant account being throttled or
    // flagged for abuse - an outage of the platform's ability to take
    // ANY payment, not just this one account's. 30/hour is far above any
    // real student's booking activity.
    const { count: recentAttempts } = await supabaseAdmin
      .from("pending_payments")
      .select("id", { count: "exact", head: true })
      .eq("student_id", user.id)
      .gte("created_at", new Date(Date.now() - 60 * 60_000).toISOString());

    if ((recentAttempts ?? 0) >= 30) {
      return jsonResponse({ error: "Çok fazla ödeme denemesi yaptın. Lütfen bir süre sonra tekrar dene." }, 429);
    }

    // a lesson booked with a credit writes no pending_payments row, so the
    // limit above never saw it: one credit, booked and cancelled in a loop,
    // sent three emails a round to any teacher. Cancelled lessons stay in
    // the table; planning a whole package (up to 20) in one go still fits.
    const { data: recentBookings } = await supabaseAdmin
      .from("bookings")
      .select("status")
      .eq("student_id", user.id)
      .gte("created_at", new Date(Date.now() - 60 * 60_000).toISOString())
      .limit(100);
    const recentlyCancelled = (recentBookings || []).filter((b: any) => b.status === "cancelled").length;
    if (recentlyCancelled >= 6 || (recentBookings || []).length >= 40) {
      return jsonResponse({ error: "Kısa sürede çok fazla ders alıp iptal ettin. Lütfen bir süre sonra tekrar dene." }, 429);
    }

    // The client used to just send `price` and this function trusted it
    // outright - anyone could tamper with the request and pay whatever
    // they wanted for any lesson. Price is now always resolved here,
    // server-side, from the teacher's real rate - the client-submitted
    // price (if any) is ignored entirely.
    //
    // Demo teachers (teachers-data.js) aren't real profiles rows, so
    // there's nothing in the database to look their price up from -
    // this mirrors that file's fixed prices. Keep the two in sync if a
    // demo teacher's price ever changes.
    const DEMO_TEACHER_PRICES: Record<string, number> = {
      sarah: 800,
      david: 650,
      emily: 500,
      michael: 900,
      anna: 550,
      james: 700,
    };

    let pricePerLesson: number;
    // migration_37.sql - which zone lesson_date/lesson_time (below) is
    // wall-clock time IN, so a credit-covered booking's date/time means
    // the same real instant everywhere else (cancel-booking, reminder
    // cron) reads it. Demo teachers have no profile row to read a real
    // timezone from, so they're always Europe/Istanbul.
    let teacherTimezone = "Europe/Istanbul";
    // hours of notice the teacher wants (12 or 24); the demo teachers have none
    let noticeHours = 0;
    let teacherEmail: string | null = null;
    let teacherRealName: string | null = null;
    const isDemoTeacher = Object.prototype.hasOwnProperty.call(DEMO_TEACHER_PRICES, teacherId);

    if (isDemoTeacher) {
      pricePerLesson = DEMO_TEACHER_PRICES[teacherId];
      if (type !== "package" && !isDemoSlotAvailable(teacherId, String(date), String(time))) {
        return jsonResponse({ error: "Öğretmen bu saatte müsait değil. Lütfen başka bir saat seç." }, 400);
      }
    } else {
      const { data: teacherProfile } = await supabaseAdmin
        .from("profiles")
        .select("id, price, status, timezone, weekly_availability, availability_dates, email, name, is_banned, hidden_from_new_students, hidden_until, min_booking_notice_hours")
        .eq("id", teacherId)
        .maybeSingle();

      if (!teacherProfile || teacherProfile.status !== "approved" || !(Number(teacherProfile.price) > 0)) {
        return jsonResponse({ error: "Öğretmen bulunamadı ya da şu anda ders vermiyor." }, 400);
      }
      // bookings.teacher_id is text, profiles.id a uuid: the same id written
      // in capitals or without dashes found the teacher here but was stored
      // as sent, so the slot, overlap and one-trial rules never matched it
      teacherId = teacherProfile.id;
      // migration_144.sql: how far ahead this teacher wants lessons booked
      noticeHours = teacherProfile.min_booking_notice_hours === 24 ? 24 : 12;

      // marketplace.js's armusFilterVisibleTeachers only hides a banned/
      // hidden teacher from the listing client-side - this function is
      // reachable directly (armusSupabase.functions.invoke) with any
      // teacherId at all, so without this the attendance-report ban/hide
      // system (migration_41.sql) does nothing to stop a student from
      // still booking and paying a teacher ARMUS has already flagged.
      // Matches armusIsTeacherHiddenFromEveryone/armusFilterVisibleTeachers:
      // banned or actively hidden_until blocks everyone; hidden_from_new_students
      // only blocks a student who has never booked this teacher before -
      // an existing student keeps their relationship with that teacher.
      const hiddenUntilStillActive = teacherProfile.hidden_until && new Date(teacherProfile.hidden_until) > new Date();
      if (teacherProfile.is_banned || hiddenUntilStillActive) {
        return jsonResponse({ error: "Öğretmen bulunamadı ya da şu anda ders vermiyor." }, 400);
      }
      if (teacherProfile.hidden_from_new_students) {
        const { count: priorBookingCount } = await supabaseAdmin
          .from("bookings")
          .select("id", { count: "exact", head: true })
          .eq("student_id", user.id)
          .eq("teacher_id", teacherId);
        if (!priorBookingCount) {
          return jsonResponse({ error: "Öğretmen bulunamadı ya da şu anda ders vermiyor." }, 400);
        }
      }
      // a teacher who blocked this student (blocked_students, the same
      // pair am_i_blocked_by checks): bookings_enforce_teacher_block
      // refuses the booking itself, but only once payment-callback writes
      // it - after the card was charged. A package would only buy lessons
      // that can never be booked. Refused here, before any charge.
      const { data: block } = await supabaseAdmin
        .from("blocked_students")
        .select("id")
        .eq("teacher_id", teacherId)
        .eq("student_id", user.id)
        .maybeSingle();
      if (block) {
        return jsonResponse({ error: BLOCKED_ERROR, blocked: true }, 403);
      }
      pricePerLesson = Number(teacherProfile.price);
      teacherTimezone = teacherProfile.timezone || "Europe/Istanbul";
      teacherEmail = teacherProfile.email || null;
      teacherRealName = teacherProfile.name || null;
      // never trust the client-supplied display name for a real teacher -
      // it's reachable directly (armusSupabase.functions.invoke) with any
      // string at all, and would otherwise end up stored on the booking/
      // pending_payments row, in the student's confirmation email, and on
      // the iyzico basket item, all showing a name that doesn't match the
      // real teacher tied to teacherId
      teacherName = teacherRealName || teacherName;

      // booking.html's picker (bookings.js's armusSlotsForDate) only ever
      // offers a time that's both on the teacher's declared grid and on
      // the half-hour - but that's client-side filtering only, and this
      // function is reachable directly (armusSupabase.functions.invoke)
      // with any date/time at all. Without this, anyone could book (and
      // pay for) a slot the teacher never opened, or one already in the
      // past - the former can then be weaponized through the
      // attendance-report system (migration_41.sql) to hide or ban a
      // teacher over a "no-show" for a lesson time they had no way of
      // knowing about; the latter lets a review be posted the instant
      // payment clears instead of after the lesson actually happens.
      if (type !== "package") {
        const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
        if (Number.isNaN(dayOfWeek)) {
          return jsonResponse({ error: "Geçersiz tarih." }, 400);
        }
        if (!isSlotInTeacherAvailability(teacherProfile.weekly_availability, teacherProfile.availability_dates, dayOfWeek, String(time))) {
          return jsonResponse({ error: "Öğretmen bu saatte müsait değil. Lütfen başka bir saat seç." }, 400);
        }
      }
    }

    if (type !== "package") {
      const lessonStart = zonedTimeToUtc(String(date), String(time), teacherTimezone);
      if (Number.isNaN(lessonStart.getTime()) || lessonStart < new Date()) {
        return jsonResponse({ error: "Geçersiz ya da geçmiş bir tarih/saat seçildi." }, 400);
      }
      // checked when the payment starts; paying can take a few minutes, and
      // a lesson paid for is then booked even if it slipped just inside
      if (noticeHours && lessonStart.getTime() < Date.now() + noticeHours * 3_600_000) {
        return jsonResponse({ error: `Bu öğretmen derslerin en az ${noticeHours} saat önceden alınmasını istiyor. Lütfen daha ileri bir saat seç.`, code: "booking_notice" }, 400);
      }
      // the same limit as moving a lesson (reschedule-booking): a lesson
      // booked years ahead only parked a credit past its expiry - cancelled
      // later, it came back with 30 more days, again and again
      if (lessonStart.getTime() > Date.now() + MAX_DAYS_AHEAD * 86_400_000) {
        return jsonResponse({ error: `Ders en fazla ${MAX_DAYS_AHEAD} gün sonrası için alınabilir.` }, 400);
      }
    }

    // the picker's list of taken times can be minutes old (or have failed to
    // load): without this the card was charged for a time somebody else
    // already had, and the student got a credit instead of the lesson. Two
    // students paying at the same moment still end in payment-callback's
    // slot_taken. The same check as reschedule-booking's.
    if (type !== "package") {
      const newStart = zonedTimeToUtc(String(date), String(time), teacherTimezone).getTime();
      const { data: nearby } = await supabaseAdmin
        .from("bookings")
        .select("lesson_date, lesson_time, teacher_timezone, duration_minutes")
        .eq("teacher_id", teacherId)
        .neq("status", "cancelled")
        .gte("lesson_date", new Date(newStart - 2 * 86_400_000).toISOString().slice(0, 10))
        .lte("lesson_date", new Date(newStart + 2 * 86_400_000).toISOString().slice(0, 10));
      const taken = (nearby || []).some((b: any) => {
        const start = zonedTimeToUtc(b.lesson_date, b.lesson_time, b.teacher_timezone).getTime();
        const minutes = Number(b.duration_minutes) === 25 ? 25 : 50;
        return start < newStart + durationMinutes * 60_000 && start + minutes * 60_000 > newStart;
      });
      if (taken) {
        return jsonResponse({ error: "Bu saat başka bir öğrenci tarafından alındı. Lütfen başka bir saat seç.", code: "slot_taken" }, 409);
      }

      // the student's own lessons, with any teacher: nothing stopped two
      // lessons at the same time, one of them lost for sure
      const { data: ownNearby } = await supabaseAdmin
        .from("bookings")
        .select("lesson_date, lesson_time, teacher_timezone, duration_minutes")
        .eq("student_id", user.id)
        .neq("status", "cancelled")
        .gte("lesson_date", new Date(newStart - 2 * 86_400_000).toISOString().slice(0, 10))
        .lte("lesson_date", new Date(newStart + 2 * 86_400_000).toISOString().slice(0, 10));
      const busyMyself = (ownNearby || []).some((b: any) => {
        const start = zonedTimeToUtc(b.lesson_date, b.lesson_time, b.teacher_timezone).getTime();
        const minutes = Number(b.duration_minutes) === 25 ? 25 : 50;
        return start < newStart + durationMinutes * 60_000 && start + minutes * 60_000 > newStart;
      });
      if (busyMyself) {
        return jsonResponse({ error: "Bu saatte zaten başka bir dersin var. Lütfen başka bir saat seç.", code: "own_lesson" }, 409);
      }
    }

    // one trial per teacher (migration_110.sql's has_taken_trial - the
    // bookings_enforce_one_trial trigger is the real gate; this just
    // refuses before any card step instead of after)
    if (type === "trial") {
      const { data: earlierTrials } = await supabaseAdmin
        .from("bookings")
        .select("id, status, late_cancel")
        .eq("student_id", user.id)
        .eq("teacher_id", teacherId)
        .eq("type", "trial");
      if ((earlierTrials || []).some((b: any) => b.status !== "cancelled" || b.late_cancel === true)) {
        return jsonResponse({ error: TRIAL_TAKEN_ERROR, trialAlreadyTaken: true }, 409);
      }
    }

    // a 25-minute trial: half the teacher's lesson price, in whole lira
    const lessonPrice = durationMinutes === 25 ? Math.round(pricePerLesson / 2) : pricePerLesson;
    const numericPrice = type === "package" ? pricePerLesson * numericQuantity : lessonPrice;
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      return jsonResponse({ error: "Geçersiz fiyat." }, 400);
    }

    const conversationId = crypto.randomUUID();
    const nameParts = (profile.name || "ARMUS Kullanıcısı").trim().split(/\s+/);
    const firstName = nameParts[0] || "ARMUS";
    const lastName = nameParts.slice(1).join(" ") || "Kullanıcı";

    // does an available lesson credit cover this booking? Same teacher as
    // the credit covers any lesson type; a credit from a different teacher
    // only covers a trial lesson (see migration_28.sql), up to what it's
    // worth (migration_110.sql, pickCreditForBooking). Packages are
    // always a real charge - never covered by an existing credit, since
    // buying a package is what CREATES credits, not what consumes them.
    const { data: credits } = type !== "package"
      ? await supabaseAdmin
          .from("lesson_credits")
          .select("*")
          .eq("student_id", user.id)
          .eq("status", "available")
          // the daily job expires them; until it runs an expired one must
          // not pay for anything
          .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
          .order("created_at", { ascending: true })
      : { data: null };

    const coverage = type !== "package" ? pickCreditForBooking(credits || [], teacherId, type, numericPrice, durationMinutes) : null;
    const appliedCredit = coverage && coverage.topUp === 0 ? coverage.credit : null;
    // a credit worth less than this trial: it pays its part, the card the rest
    const topUpCredit = coverage && coverage.topUp > 0 ? coverage.credit : null;

    // the student's own unfinished card page can be holding a credit that
    // would have paid for this one (a top-up, released by the reconcile run
    // 35-50 minutes later). It can't be handed back sooner - that page can
    // still be paid - so say what's going on instead of asking for the full
    // price as if the credit were gone.
    if (type !== "package" && !appliedCredit) {
      const { data: heldCredits } = await supabaseAdmin
        .from("lesson_credits")
        .select("*")
        .eq("student_id", user.id)
        .eq("status", "reserved")
        .not("reserved_payment_id", "is", null);
      const held = pickCreditForBooking(heldCredits || [], teacherId, type, numericPrice, durationMinutes);
      if (held && (!topUpCredit || held.topUp < (coverage?.topUp ?? 0))) {
        return jsonResponse({
          error: "Ders hakkın, tamamlamadığın bir ödeme sayfasında bekliyor. O ödemeyi tamamlayabilir ya da ders hakkın geri gelince (en geç 1 saat içinde) tekrar deneyebilirsin.",
          code: "credit_held",
        }, 409);
      }
    }

    // a credit covers this booking - book it now, no card charge, no
    // iyzico step, and deliberately no pending_payments row at all (see
    // this file's header comment for why that matters)
    if (appliedCredit && coverage) {

      // Claim the credit with a conditional update (status must still be
      // "available") BEFORE creating the booking, instead of trusting the
      // "credits" SELECT above and updating unconditionally afterwards.
      // Two of the student's own requests racing (a double-submit, two
      // open tabs, a retried request) could otherwise both pass that
      // SELECT while the credit was still "available" in both, both
      // create a real booking, and only then both write
      // status: "used" - the second write succeeding too, silently,
      // since it was never conditioned on the row still being
      // available. That's a real free lesson: one credit funding two
      // bookings. This update returning no row means someone else (or
      // another request from this same one) already won the race, so
      // this request never gets to create a booking at all.
      const { data: claimedCredit } = await supabaseAdmin
        .from("lesson_credits")
        .update({ status: "used", used_at: new Date().toISOString() })
        .eq("id", appliedCredit.id)
        .eq("status", "available")
        .select()
        .maybeSingle();

      if (!claimedCredit) {
        return jsonResponse({ error: "Bu kredi az önce kullanıldı. Lütfen sayfayı yenileyip tekrar dene." }, 409);
      }

      const { data: booking, error: bookingError } = await supabaseAdmin
        .from("bookings")
        .insert({
          student_id: user.id,
          student_name: profile.name,
          teacher_id: teacherId,
          teacher_name: teacherName,
          type,
          lesson_date: date,
          lesson_time: time,
          teacher_timezone: teacherTimezone,
          // what this lesson was paid for: the credit's own value with its
          // teacher (a price rise since doesn't cost the student), the
          // teacher's price otherwise
          price: coverage.bookingPrice,
          ...durationField,
        })
        .select()
        .single();

      if (bookingError || !booking) {

        // the credit is already claimed at this point but no booking got
        // created - release it back to available so it isn't wasted
        await supabaseAdmin
          .from("lesson_credits")
          .update({ status: "available", used_at: null })
          .eq("id", appliedCredit.id);

        // 23505 = unique_violation - someone else booked this exact
        // teacher/date/time first (bookings_teacher_slot_unique, see
        // migration_35.sql). AR001 = the bookings_enforce_no_overlap
        // trigger (migration_103.sql) - someone else booked an
        // OVERLAPPING but not identical slot (the lesson runs 50
        // minutes on a 30-minute grid, so e.g. 10:00 and 10:30 overlap
        // without ever colliding on the exact (date, time) the unique
        // index checks). Nothing was charged on this path (it's
        // credit-covered), so it's safe to just ask them to pick again
        // either way.
        if (bookingError?.code === "23505" || bookingError?.code === "AR001") {
          return jsonResponse({ error: "Bu saat başka bir öğrenci tarafından alındı. Lütfen başka bir saat seç." }, 409);
        }
        // AR002 = bookings_enforce_teacher_not_banned (migration_104.sql):
        // the teacher's account was closed in the instant between this
        // request's own is_banned check above and this insert. The credit
        // was already released back above, nothing was charged.
        if (bookingError?.code === "AR002") {
          return jsonResponse({ error: "Öğretmen bulunamadı ya da şu anda ders vermiyor." }, 400);
        }
        // AR005 = bookings_enforce_one_trial (migration_110.sql): another
        // request booked a trial with this teacher in the meantime
        if (bookingError?.code === "AR005") {
          return jsonResponse({ error: TRIAL_TAKEN_ERROR, trialAlreadyTaken: true }, 409);
        }
        // AR007 = bookings_enforce_student_can_book (migration_112.sql)
        if (bookingError?.code === "AR007") {
          return jsonResponse({ error: ACCOUNT_LOCKED_ERROR, accountLocked: true }, 403);
        }
        // bookings_enforce_teacher_block: blocked since the check above
        if (isTeacherBlockError(bookingError)) {
          return jsonResponse({ error: BLOCKED_ERROR, blocked: true }, 403);
        }
        console.error("credit-covered booking insert failed", bookingError);
        return jsonResponse({ error: "Rezervasyon oluşturulamadı." }, 500);
      }

      await supabaseAdmin
        .from("lesson_credits")
        .update({ used_booking_id: booking.id })
        .eq("id", appliedCredit.id);

      const lessonInstant = zonedTimeToUtc(String(date), String(time), teacherTimezone);
      const typeLabel = type === "trial" ? (durationMinutes === 25 ? "25 dakikalık deneme ders" : "deneme ders") : "ders";
      const joinUrl = `${SITE_URL}/my-lessons.html`;

      if (profile.email) {
        await sendEmail(
          profile.email,
          "Dersin onaylandı - ARMUS",
          bookingConfirmedEmailHtml(
            profile.name, shortDisplayName(teacherName),
            formatDateTimeLabel(lessonInstant, profile.timezone), typeLabel, joinUrl,
          ),
        );
      }
      if (teacherEmail) {
        await sendEmail(
          teacherEmail,
          "Yeni bir dersin var - ARMUS",
          bookingConfirmedEmailHtml(
            // teacherEmail is only ever set for a real teacher, whose name
            // was already copied into teacherName - the || is for the type
            // system, not a real fallback
            teacherRealName || teacherName, profile.name,
            formatDateTimeLabel(lessonInstant, teacherTimezone), typeLabel, joinUrl,
          ),
        );
      }

      return jsonResponse({ bookedDirectly: true, creditApplied: true });
    }

    const cleanPhone = normalizeTurkishGsm(phone);
    if (!cleanPhone) {
      return jsonResponse({ error: "Geçerli bir cep telefonu numarası gir." }, 400);
    }

    const cleanIdentity = String(identityNumber || "").trim();
    if (!isValidTurkishIdentityNumber(cleanIdentity)) {
      return jsonResponse({ error: "Geçerli bir T.C. kimlik numarası gir (11 haneli)." }, 400);
    }

    // Two open tabs, or a double-click on "confirm", can both reach this
    // point before either one's pending_payments row resolves - each
    // would otherwise get its own iyzico checkout page, and if both get
    // paid that's two real charges for what the student meant as one
    // booking (only one ever becomes a real booking; the other today
    // just turns into a lesson credit instead of a refund - better than
    // losing the money, but the double charge itself should never
    // happen). Block a second identical request outright while an
    // earlier one for the exact same thing is still unresolved. Scoped
    // to the last 20 minutes so an abandoned checkout (student just
    // never finishes it, no callback ever fires) doesn't lock this
    // slot/package out forever.
    const duplicateMatch = type === "package"
      ? { teacher_id: teacherId, quantity: numericQuantity }
      : { teacher_id: teacherId, lesson_date: date, lesson_time: time };

    const { data: inFlightRows } = await supabaseAdmin
      .from("pending_payments")
      .select("id, status, created_at, iyzico_token")
      .eq("student_id", user.id)
      .eq("type", type)
      .match(duplicateMatch)
      .in("status", ["pending", "processing"])
      .gte("created_at", new Date(Date.now() - 60 * 60_000).toISOString())
      .order("created_at", { ascending: false })
      .limit(5);

    const inFlight = (inFlightRows || []).some((p: any) =>
      p.status === "processing" || Date.parse(p.created_at) > Date.now() - 20 * 60_000
    );
    if (inFlight) {
      return jsonResponse({ error: "Bu işlem için zaten bir ödemen devam ediyor. Diğer sekmeyi tamamla ya da birkaç dakika sonra tekrar dene." }, 409);
    }
    // older than 20 minutes: usually just abandoned, but it can also be paid
    // with the way back to ARMUS lost (closed tab, no connection). The
    // reconcile run only gets to it after 35 minutes, and until then the
    // same lesson could be paid for a second time - so iyzico is asked.
    for (const older of inFlightRows || []) {
      if (!older.iyzico_token) continue;
      const earlier: any = await new Promise((resolve) => {
        iyzipay.checkoutForm.retrieve({ locale: Iyzipay.LOCALE.TR, token: older.iyzico_token }, (_err: unknown, res: unknown) => resolve(res));
      });
      if (earlier?.status === "success" && earlier?.paymentStatus === "SUCCESS") {
        return jsonResponse({ error: "Bu işlem için ödemen alınmış, kaydı birkaç dakika içinde tamamlanacak. Tekrar ödeme yapma; biraz sonra Derslerim sayfana bak." }, 409);
      }
    }

    // with a top-up, the card only pays the difference; booking_price is
    // what the lesson itself costs (payment-callback books it at that)
    const chargeAmount = topUpCredit && coverage ? coverage.topUp : numericPrice;

    if (!withdrawalConsent) {
      return jsonResponse({ error: "Ödemeye geçmek için cayma hakkıyla ilgili onay kutusunu işaretlemelisin.", consentRequired: true }, 400);
    }

    const { data: pending, error: pendingError } = await supabaseAdmin
      .from("pending_payments")
      .insert({
        conversation_id: conversationId,
        student_id: user.id,
        student_name: profile.name,
        teacher_id: teacherId,
        teacher_name: teacherName,
        type,
        lesson_date: type === "package" ? null : date,
        lesson_time: type === "package" ? null : time,
        // the zone this time was chosen in (migration_145.sql)
        teacher_timezone: type === "package" ? null : teacherTimezone,
        quantity: type === "package" ? numericQuantity : null,
        price: chargeAmount,
        booking_price: topUpCredit && coverage ? coverage.bookingPrice : null,
        credit_id: topUpCredit ? topUpCredit.id : null,
        ...durationField,
        status: "pending",
        withdrawal_consent_at: new Date().toISOString(),
        client_ip: trustedClientIp(req),
      })
      .select()
      .single();

    if (pendingError || !pending) {
      console.error("pending_payments insert failed", pendingError);
      return jsonResponse({ error: "Ödeme başlatılamadı." }, 500);
    }

    // hold the credit while the student is on iyzico's page - conditional
    // on it still being available, same race as the credit-covered path.
    // payment-callback (or its reconcile run, if the student never comes
    // back) uses it or hands it back.
    if (topUpCredit) {
      const { data: reservedCredit } = await supabaseAdmin
        .from("lesson_credits")
        .update({ status: "reserved", reserved_payment_id: pending.id })
        .eq("id", topUpCredit.id)
        .eq("status", "available")
        .select()
        .maybeSingle();
      if (!reservedCredit) {
        await supabaseAdmin.from("pending_payments").update({ status: "failed" }).eq("id", pending.id);
        return jsonResponse({ error: "Bu kredi az önce kullanıldı. Lütfen sayfayı yenileyip tekrar dene." }, 409);
      }
    }

    const releaseTopUpCredit = async () => {
      if (!topUpCredit) return;
      await supabaseAdmin
        .from("lesson_credits")
        .update({ status: "available", reserved_payment_id: null })
        .eq("id", topUpCredit.id)
        .eq("reserved_payment_id", pending.id)
        .eq("status", "reserved");
    };

    const callbackUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/payment-callback`;
    const addressLine = profile.city || "Türkiye";

    const iyzicoRequest = {
      locale: Iyzipay.LOCALE.TR,
      conversationId,
      price: chargeAmount.toFixed(2),
      paidPrice: chargeAmount.toFixed(2),
      currency: Iyzipay.CURRENCY.TRY,
      basketId: pending.id,
      paymentGroup: Iyzipay.PAYMENT_GROUP.PRODUCT,
      callbackUrl,
      buyer: {
        id: user.id,
        name: firstName,
        surname: lastName,
        gsmNumber: cleanPhone,
        email: profile.email || user.email,
        identityNumber: cleanIdentity,
        registrationAddress: addressLine,
        // x-forwarded-for is "client, proxy1, proxy2, ..." as a request
        // passes through hops - the FIRST entry is client-supplied and
        // trivially spoofable (functions.invoke lets a caller set
        // arbitrary headers), but the LAST entry is the one appended by
        // our own edge network's trusted final hop. Sending the
        // spoofable first entry to iyzico's buyer.ip let a caller mask
        // the real originating IP on a fraudulent card attempt from
        // whatever fraud/3-D-Secure risk scoring iyzico does with it -
        // same class of bug already fixed in send-contact-email/site-chat.
        ip: req.headers.get("x-forwarded-for")?.split(",").pop()?.trim() || "85.34.78.112",
        city: profile.city || "İstanbul",
        country: "Turkey",
      },
      shippingAddress: {
        contactName: profile.name || "ARMUS Kullanıcısı",
        city: profile.city || "İstanbul",
        country: "Turkey",
        address: addressLine,
      },
      billingAddress: {
        contactName: profile.name || "ARMUS Kullanıcısı",
        city: profile.city || "İstanbul",
        country: "Turkey",
        address: addressLine,
      },
      basketItems: [
        {
          id: pending.id,
          name: type === "package"
            ? `${numericQuantity} Ders Paketi - ${teacherName}`
            : `${type === "trial" ? "Deneme Dersi" : "Ders"}${topUpCredit ? " (ders hakkı farkı)" : ""} - ${teacherName}`,
          category1: "Eğitim",
          itemType: Iyzipay.BASKET_ITEM_TYPE.VIRTUAL,
          price: chargeAmount.toFixed(2),
        },
      ],
    };

    // a throw here (network) leaves the row pending with no token - the
    // reconcile run expires it and hands a held credit back
    const result: any = await new Promise((resolve, reject) => {
      iyzipay.checkoutFormInitialize.create(iyzicoRequest, (err: unknown, res: unknown) => {
        if (err) reject(err); else resolve(res);
      });
    });

    if (result.status !== "success") {
      await supabaseAdmin.from("pending_payments").update({ status: "failed" }).eq("id", pending.id);
      await releaseTopUpCredit();
      console.error("iyzico initialize failed", result);
      return jsonResponse({ error: result.errorMessage || "Ödeme başlatılamadı." }, 500);
    }

    await supabaseAdmin
      .from("pending_payments")
      .update({ iyzico_token: result.token })
      .eq("id", pending.id);

    return jsonResponse({ paymentPageUrl: result.paymentPageUrl });

  } catch (err) {
    console.error(err);
    return jsonResponse({ error: "Beklenmeyen bir hata oluştu." }, 500);
  }
});
