// ARMUS - emails a "your lesson starts soon" reminder for one booking,
// via Resend. Called by the armus-lesson-reminders cron job (see the
// bottom of schema.sql / migration_23.sql) roughly 50-70 minutes before
// each lesson - never called directly by the site itself.
//
// IMPORTANT: after deploying this function, go to its Settings and turn
// OFF "Verify JWT" (Enforce JWT Verification) - the cron job's HTTP call
// carries no Supabase auth token, same as payment-callback.
//
// Since Verify JWT is off, anyone who guessed a real booking_id (it's
// embedded in class.html?booking=<id> links and in confirmation emails,
// so it's not exactly secret) could otherwise call this function
// directly - the TRIGGER_SECRET header check below closes that, same as
// send-review-reminder/send-message-notification/send-teacher-status-email:
// the cron job sends this same secret in a header, and requests without
// it are rejected. Without this check, a student or teacher could claim
// reminder_sent early (permanently suppressing their own real reminder)
// or force a "starts soon" email for a lesson that's actually days away.
//
// Needs these secrets set (Edge Functions -> Manage secrets):
//   RESEND_API_KEY
//   TRIGGER_SECRET - shared with the armus-lesson-reminders cron job -
//     make sure the cron job's HTTP call sends it as the
//     x-armus-trigger-secret header (see send-review-reminder's cron
//     migration, migration_65.sql, for the pattern to copy). Also sent on
//     to send-push-notification, which pushes the same reminder to both
//     sides' phones (and browsers).
// Optional:
//   EMAIL_FROM - defaults to "ARMUS <onboarding@resend.dev>"
//   SITE_URL - defaults to "https://armus.com.tr", but set it explicitly
//     in the function's own secrets rather than relying on that default

import { createClient } from "npm:@supabase/supabase-js@2";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const TRIGGER_SECRET = Deno.env.get("TRIGGER_SECRET") ?? "";
const FROM_EMAIL = Deno.env.get("EMAIL_FROM") ?? "ARMUS <onboarding@resend.dev>";
const SITE_URL = (Deno.env.get("SITE_URL") ?? "https://armus.com.tr").replace(/\/$/, "");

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

// lesson_date/lesson_time are plain wall-clock strings with no zone of
// their own - teacherTimezone (bookings.teacher_timezone, migration_37.sql)
// says which IANA zone they're wall-clock time IN. This turns them into
// the real UTC instant, correctly handling DST for any zone - the
// standard "double conversion" trick: format a UTC guess back in the
// target zone, see how far off the wall-clock reading is, and shift by
// that difference.
function zonedTimeToUtc(dateKey: string, time: string, teacherTimezone: string): Date {
  const guess = new Date(`${dateKey}T${time}:00Z`);
  // the zone's UTC offset (ms) at one instant
  const offsetAt = (instant: Date) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: safeZone(teacherTimezone),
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

// The lesson's real UTC instant, formatted back out in ONE SPECIFIC
// recipient's own timezone (profiles.timezone) - a student in Istanbul
// and a teacher travelling abroad can each get a correct "starts soon"
// email in their own local time from the same booking.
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

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

// recipientName/otherName ultimately come from profiles.name, which a
// student or teacher sets themselves at signup - without this, either
// side of a booking could put arbitrary markup in their own display name
// and have it injected straight into an email sent to the OTHER
// participant (e.g. a fake link overlaid on the real "Derse Katıl" button).
function escapeHtml(str: string) {
  return str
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

function reminderEmailHtml(recipientName: string, otherName: string, whenLabel: string, joinUrl: string) {
  return `
  <div style="background:#0d0d0f;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:440px;margin:0 auto;background:#1a1712;border:1px solid #2e2a22;border-radius:16px;padding:32px;text-align:center;">
      <div style="font-size:22px;font-weight:800;letter-spacing:-1px;background:linear-gradient(90deg,#e8c777,#b8860b);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:24px;">ARMUS</div>
      <p style="color:#f4f4f2;font-size:14px;margin:0 0 6px;">Merhaba ${escapeHtml(recipientName || "")},</p>
      <p style="color:#a3a3a6;font-size:13px;line-height:1.6;margin:0 0 22px;">
        <strong style="color:#f4f4f2;">${escapeHtml(otherName || "")}</strong> ile dersin yaklaşıyor:<br>
        <strong style="color:#e8c777;">${whenLabel}</strong>
      </p>
      <a href="${joinUrl}" style="display:inline-block;background:linear-gradient(90deg,#e8c777,#b8860b);color:#1c1c1e;font-size:14px;font-weight:700;padding:13px 26px;border-radius:12px;text-decoration:none;">Derse Katıl</a>
      <p style="color:#66666a;font-size:11px;margin:26px 0 0;">Ders saatine kadar hazır olman gerekmez, bu bağlantı ders başladığında açılacak.</p>
    </div>
  </div>`;
}

async function sendEmail(to: string, subject: string, html: string) {
  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: FROM_EMAIL, to, subject, html }),
  });
  if (!resp.ok) console.error("resend send failed", to, await resp.text());
  return resp.ok;
}

Deno.serve(async (req) => {
  // set once this run has claimed the booking: whatever goes wrong after
  // that, the claim is given back so the next run tries again
  let giveBack: (() => Promise<unknown>) | null = null;
  try {
    if (!TRIGGER_SECRET || req.headers.get("x-armus-trigger-secret") !== TRIGGER_SECRET) {
      return new Response("unauthorized", { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const bookingId = body.booking_id;
    if (!bookingId) return new Response("missing booking_id", { status: 400 });

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Atomically claim this booking before doing any work: the cron's
    // 50-70 minute matching window is intentionally 20 minutes wide while
    // it runs every 10 minutes (schema.sql), as a safety net so a failed
    // call gets retried on the next run - but that same overlap means two
    // runs can both see reminder_sent = false if the first is still in
    // flight, and without claiming atomically here both would send
    // duplicate emails. A plain SELECT-then-UPDATE (the previous version
    // of this function) can't prevent that.
    // status = 'confirmed' matches the cron's own SELECT filter
    // (schema.sql) - without it, a booking cancelled between the cron's
    // SELECT and this call still gets claimed and emailed "your lesson is
    // starting soon" for a lesson that's no longer happening.
    const { data: booking } = await supabaseAdmin
      .from("bookings")
      .update({ reminder_sent: true })
      .eq("id", bookingId)
      .eq("reminder_sent", false)
      .eq("status", "confirmed")
      .select()
      .maybeSingle();

    // already claimed by another run, cancelled since the cron selected
    // it, or doesn't exist any more - nothing to do, this isn't an error
    if (!booking) return new Response("skip", { status: 200 });
    giveBack = async () => await supabaseAdmin.from("bookings").update({ reminder_sent: false }).eq("id", bookingId);

    const lessonInstant = zonedTimeToUtc(booking.lesson_date, booking.lesson_time, booking.teacher_timezone);
    const joinUrl = `${SITE_URL}/class.html?booking=${booking.id}`;
    const subject = "Dersin yaklaşıyor | ARMUS";

    // Starts true and is only ANDed with a real send result - a student
    // or (real, non-demo) teacher profile existing but its email fetch
    // coming back empty used to leave allSent untouched at its initial
    // true, silently marking the reminder "sent" with zero emails
    // actually sent and no retry. A real account always has a required
    // email (handle_new_user copies it from auth.users.email at signup),
    // so failing to find one here is a data/fetch problem worth retrying,
    // not a reason to consider this reminder handled.
    let allSent = true;

    const { data: studentProfile } = await supabaseAdmin
      .from("profiles")
      .select("email, name, timezone")
      .eq("id", booking.student_id)
      .maybeSingle();

    // migration_142.sql: each side is marked once it got its email, so a
    // retry after one failed email only goes to the one who missed it
    // (it re-sent both; with the cron's window, 2-3 copies)
    if (booking.reminder_student_sent) {
      // already had it in an earlier run
    } else if (studentProfile?.email) {
      const studentWhenLabel = formatDateTimeLabel(lessonInstant, studentProfile.timezone);
      const ok = await sendEmail(studentProfile.email, subject, reminderEmailHtml(studentProfile.name, shortDisplayName(booking.teacher_name), studentWhenLabel, joinUrl));
      if (ok) await supabaseAdmin.from("bookings").update({ reminder_student_sent: true }).eq("id", bookingId);
      allSent = allSent && ok;
    } else {
      allSent = false;
    }

    // teacher_id can be a demo teacher (teachers-data.js, not a real
    // Supabase user/profile) - only look one up when it's a real UUID.
    // A demo teacher has no real account to email at all, so that case
    // deliberately never touches allSent - there's nothing missing.
    if (isUuid(booking.teacher_id) && !booking.reminder_teacher_sent) {
      const { data: teacherProfile } = await supabaseAdmin
        .from("profiles")
        .select("email, name, timezone")
        .eq("id", booking.teacher_id)
        .maybeSingle();

      if (teacherProfile?.email) {
        const teacherWhenLabel = formatDateTimeLabel(lessonInstant, teacherProfile.timezone);
        const ok = await sendEmail(teacherProfile.email, subject, reminderEmailHtml(teacherProfile.name, booking.student_name, teacherWhenLabel, joinUrl));
        if (ok) await supabaseAdmin.from("bookings").update({ reminder_teacher_sent: true }).eq("id", bookingId);
        allSent = allSent && ok;
      } else {
        allSent = false;
      }
    }

    // the phone/browser notification goes out once (migration_145.sql's
    // reminder_push_sent): with both emails failing, every retry counted as
    // the first run and sent it again
    if (!booking.reminder_push_sent) try {
      await supabaseAdmin.from("bookings").update({ reminder_push_sent: true }).eq("id", bookingId);
      const pushResp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/send-push-notification`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-armus-trigger-secret": TRIGGER_SECRET },
        body: JSON.stringify({ type: "lesson_reminder", booking_id: booking.id }),
      });
      if (!pushResp.ok) console.error("reminder push failed", pushResp.status, await pushResp.text());
    } catch (err) {
      console.error("reminder push threw", err);
    }

    // Resend actually failing (rate limit, outage, bad key) used to still
    // get marked reminder_sent - silently losing the reminder for good,
    // exactly what the cron's wide matching window was meant to prevent.
    // Un-claim it here so the next run retries instead.
    if (!allSent) {
      await giveBack();
      return new Response("partial failure, will retry", { status: 200 });
    }

    return new Response("sent", { status: 200 });

  } catch (err) {
    console.error(err);
    try { await giveBack?.(); } catch (undoErr) { console.error("giving the reminder back failed", undoErr); }
    return new Response("error", { status: 500 });
  }
});
