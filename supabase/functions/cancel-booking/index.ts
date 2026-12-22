// ARMUS - cancels a booking and, when eligible, grants the student one
// lesson credit tied to that lesson's teacher (see migration_28.sql) -
// not money, a lesson owed back. Called by the student (my-lessons.html),
// the teacher (dashboard.html), or an admin (admin.html) - all three go
// through this one function so a credit is never skipped just because
// cancellation happened from a different panel.
//
// Policy (Preply's cancellation policy, 12-hour window):
//   - admin cancels: the lesson always goes back to the student's balance
//   - teacher cancels: always goes back too (not the student's fault)
//   - student cancels >= 12 hours before the lesson: goes back to their
//     balance, the teacher isn't paid
//   - student cancels < 12 hours before the lesson: "Cancelled and Paid"
//     (bookings.late_cancel, migration_105.sql) - nothing goes back, and
//     a regular lesson is paid to the teacher exactly as if it had
//     happened, since their time was reserved (a late-cancelled TRIAL
//     follows the existing trial rule - its fee stays with ARMUS). The
//     booking is still cancelled either way, which frees the slot.
// A teacher can cancel at most 3 lessons per calendar month
// (migration_107.sql's bookings_enforce_teacher_cancel_limit refuses the
// 4th with AR003). A teacher's cancellation less than 12 hours before
// the lesson counts as 2 (bookings.cancel_weight, migration_112.sql).
// Cancelling the lessons of a student the teacher is blocking
// (teacher-blocks.js) doesn't count - see counts_as_teacher_cancel -
// unless they unblock within 30 days (migration_112.sql).
// "Goes back to the balance" means (migration_110.sql's
// refund_booking_to_credit, which this calls): a card-paid lesson grants
// a new lesson credit tied to that teacher, worth what was paid; a lesson
// that was itself paid for with a credit gets THAT SAME credit back
// (status flipped back to available), never a freshly minted one; a
// credit topped up by card gets that credit back worth the whole lesson,
// tied to this lesson's teacher. Restoring rather than minting
// is what makes it safe to refund a credit-paid lesson even when the
// STUDENT cancels it (this used to give them nothing, to stop credit
// "farming"): a credit tied to teacher A, spent on a trial with teacher
// B, would otherwise come back as a brand-new credit tied to B - good
// for a full lesson with B - turning a cheap teacher's credit into an
// expensive teacher's lesson. Getting the original credit back can never
// be worth more than what was spent. A booking with no successful
// payment on file (pre-payment-system bookings) simply has nothing to
// give back - it still gets cancelled normally.
//
// Also sends a cancellation email (RESEND_API_KEY, EMAIL_FROM secrets,
// same as the other Edge Functions) to whichever participant did NOT
// initiate the cancellation - the one who clicked "cancel" already gets
// immediate feedback in the UI, so re-emailing them their own action
// would just be noise. An admin cancellation notifies both, since
// neither participant did it themselves.
//
// SITE_URL, RESEND_API_KEY, EMAIL_FROM - same as create-payment /
// payment-callback / send-lesson-reminder.

import { createClient } from "npm:@supabase/supabase-js@2";

// mirrored by bookings.js's ARMUS_FREE_CANCEL_HOURS (my-lessons.html's
// refund hint) - keep the two in sync
const FREE_CANCEL_HOURS = 12;
const SITE_URL = (Deno.env.get("SITE_URL") ?? "https://armus.com.tr").replace(/\/$/, "");
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("EMAIL_FROM") ?? "ARMUS <onboarding@resend.dev>";

const DAY_NAMES = ["Paz", "Pzt", "Sal", "Çar", "Per", "Cum", "Cmt"];
const MONTH_NAMES = [
  "Oca", "Şub", "Mar", "Nis", "May", "Haz",
  "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara",
];
const EN_WEEKDAY_ORDER = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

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

function cancelledEmailHtml(recipientName: string, otherName: string, whenLabel: string, note: string) {
  return `
  <div style="background:#0d0d0f;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:440px;margin:0 auto;background:#1a1712;border:1px solid #2e2a22;border-radius:16px;padding:32px;text-align:center;">
      <div style="font-size:22px;font-weight:800;letter-spacing:-1px;background:linear-gradient(90deg,#e8c777,#b8860b);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:24px;">ARMUS</div>
      <p style="color:#f4f4f2;font-size:14px;margin:0 0 6px;">Merhaba ${escapeHtml(recipientName)},</p>
      <p style="color:#a3a3a6;font-size:13px;line-height:1.6;margin:0 0 10px;">
        <strong style="color:#f4f4f2;">${escapeHtml(otherName)}</strong> ile
        <strong style="color:#e8c777;">${whenLabel}</strong> için planlanan ders iptal edildi.
      </p>
      <p style="color:#a3a3a6;font-size:12.5px;line-height:1.6;margin:0 0 22px;">${escapeHtml(note)}</p>
      <a href="${SITE_URL}/my-lessons.html" style="display:inline-block;background:linear-gradient(90deg,#e8c777,#b8860b);color:#1c1c1e;font-size:14px;font-weight:700;padding:13px 26px;border-radius:12px;text-decoration:none;">Derslerimi Gör</a>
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

// lesson_date/lesson_time are plain wall-clock strings with no zone of
// their own - booking.teacher_timezone (migration_37.sql) says which
// IANA zone they're wall-clock time IN. This turns them into the real
// UTC instant, correctly handling DST for any zone (not just
// Europe/Istanbul, which has none) - the standard "double conversion"
// trick: format a UTC guess back in the target zone, see how far off the
// wall-clock reading is, and shift by that difference. Without this, the
// "lesson already passed" check and the free-cancellation window
// below were computed as if lesson_date/lesson_time were UTC, which for
// an Europe/Istanbul (UTC+3) teacher put both about 3 hours later than
// the real lesson time.
function armusZonedTimeToUtc(dateStr: string, timeStr: string, timeZone: string): Date {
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

    const body = await req.json().catch(() => ({}));
    const bookingId = body.booking_id;
    if (!bookingId) return jsonResponse({ error: "booking_id gerekli." }, 400);

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: booking } = await supabaseAdmin
      .from("bookings")
      .select("*")
      .eq("id", bookingId)
      .maybeSingle();

    if (!booking) return jsonResponse({ error: "Rezervasyon bulunamadı." }, 404);
    if (booking.status === "cancelled") return jsonResponse({ error: "Bu rezervasyon zaten iptal edilmiş." }, 400);

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("is_admin")
      .eq("id", user.id)
      .maybeSingle();

    const isAdmin = profile?.is_admin === true;
    const isStudent = user.id === booking.student_id;
    const isTeacher = String(user.id) === booking.teacher_id;

    if (!isAdmin && !isStudent && !isTeacher) {
      return jsonResponse({ error: "Bu rezervasyonu iptal etme yetkin yok." }, 403);
    }

    const lessonStart = armusZonedTimeToUtc(booking.lesson_date, booking.lesson_time, booking.teacher_timezone);
    if (new Date() > lessonStart) {
      return jsonResponse({ error: "Bu dersin zamanı geçti, iptal edilemez." }, 400);
    }

    let cancelledBy: string;
    let refundEligible: boolean;
    const hoursUntilLesson = (lessonStart.getTime() - Date.now()) / 3_600_000;

    if (isAdmin) {
      cancelledBy = "admin";
      refundEligible = true;
    } else if (isStudent) {
      cancelledBy = "student";
      refundEligible = hoursUntilLesson >= FREE_CANCEL_HOURS;
    } else {
      cancelledBy = "teacher";
      refundEligible = true;
    }

    // Claim the cancellation with a conditional update (status must
    // still be "confirmed") BEFORE granting any credit, instead of
    // trusting the "booking.status === 'cancelled'" check above (done
    // against a SELECT taken before any of this) and writing
    // status: "cancelled" unconditionally at the very end. Two calls
    // racing for the same booking - a double-clicked cancel button, a
    // retried request after a slow response, the student and an admin
    // both cancelling within the same instant - could otherwise both
    // pass that early check while the booking was still "confirmed" in
    // both, and both go on to grant a lesson credit below: one
    // cancelled booking silently refunded twice. This update affecting
    // no row means another request already won the race and this one
    // stops here, before anything gets credited.
    // "Cancelled and Paid" - a student cancelling inside the 12-hour
    // window (see this file's header)
    const lateCancel = cancelledBy === "student" && !refundEligible;

    // migration_107.sql: a teacher's own cancellation counts toward their
    // monthly cap - unless they're blocking this student (teacher-blocks.js
    // inserts the block first, then cancels the pair's lessons)
    let countsAsTeacherCancel = false;
    // migration_112.sql: a teacher's last-minute cancellation weighs 2
    const cancelWeight = cancelledBy === "teacher" && hoursUntilLesson < FREE_CANCEL_HOURS ? 2 : 1;
    if (cancelledBy === "teacher") {
      const { data: block } = await supabaseAdmin
        .from("blocked_students")
        .select("id")
        .eq("teacher_id", user.id)
        .eq("student_id", booking.student_id)
        .maybeSingle();
      countsAsTeacherCancel = !block;
    }

    // migration_145.sql: the cancellation and the student's credit are one
    // step in the database. They used to be two calls, and a lost
    // connection between them left the lesson cancelled and the credit
    // gone, with nothing that ever repaired it. The credit itself is still
    // refund_booking_to_credit (migration_110.sql) - card-paid: a new
    // credit with this teacher worth what was paid; credit-paid: that same
    // credit back; a card top-up on a credit: that credit back worth the
    // whole lesson, with this teacher.
    const { data: outcome, error: claimError } = await supabaseAdmin.rpc("cancel_booking_with_credit", {
      p_booking_id: booking.id,
      p_cancelled_by: cancelledBy,
      p_late_cancel: lateCancel,
      p_counts_as_teacher_cancel: countsAsTeacherCancel,
      p_cancel_weight: cancelWeight,
      p_give_credit: refundEligible,
    });

    if (claimError?.code === "AR003") {
      return jsonResponse({
        error: cancelWeight === 2
          ? "Derse 12 saatten az kala yapılan iptal 2 iptal hakkı sayılır ve bu ay bunun için yeterli hakkın kalmadı (ayda en fazla 3). Dersin saatini değiştirmek için öğrencine \"Saat Öner\" ile yeni bir saat önerebilirsin; gerçekten acil bir durumsa destek ekibimize yaz."
          : "Bu ay 3 ders iptal hakkını kullandın. Dersin saatini değiştirmek için öğrencine \"Saat Öner\" ile yeni bir saat önerebilirsin; gerçekten acil bir durumsa destek ekibimize yaz.",
        limitReached: true,
      }, 409);
    }

    if (claimError) {
      // nothing was changed - the lesson is still on
      console.error("cancel_booking_with_credit failed", claimError);
      return jsonResponse({ error: "Ders şu anda iptal edilemedi. Lütfen biraz sonra tekrar dene." }, 500);
    }

    if (!outcome?.cancelled) {
      return jsonResponse({ error: "Bu rezervasyon zaten iptal edilmiş." }, 400);
    }

    const refunded = outcome.refunded === true;

    // blocking a student cancels their lessons through here; package
    // lessons with this teacher can't be used anymore, so say what the
    // student can do with them (migration_110.sql, my-lessons.html)
    let strandedPackageNote = "";
    if (cancelledBy === "teacher" && !countsAsTeacherCancel) {
      const { count: packageLessons } = await supabaseAdmin
        .from("lesson_credits")
        .select("id", { count: "exact", head: true })
        .eq("student_id", booking.student_id)
        .eq("teacher_id", booking.teacher_id)
        .eq("source", "package")
        .eq("status", "available");
      if (packageLessons) {
        strandedPackageNote = ` Bu öğretmenle paketinden kalan ${packageLessons} ders için "Derslerim" sayfasından para iadesi isteyebilir ya da paketini başka bir öğretmene aktarabilirsin.`;
      }
    }

    const studentNote = (refunded
      ? "Bu ders ders hakkı olarak bakiyene geri eklendi, dilediğin zaman kullanabilirsin."
      : (cancelledBy === "student"
        ? "Derse 12 saatten az kaldığı için ders hakkı iade edilmedi."
        : "Bu ders için bir şey ödemene gerek kalmadı.")) + strandedPackageNote;
    const teacherNote = cancelledBy === "student"
      ? (lateCancel
        ? (booking.type === "trial"
          ? "Öğrenci derse 12 saatten az kala iptal etti. Bu saatin artık boş, başka bir öğrenci rezervasyon yapabilir."
          : "Öğrenci derse 12 saatten az kala iptal ettiği için bu dersin ücreti sana ödenecek. Bu saatin artık boş, başka bir öğrenci rezervasyon yapabilir.")
        : "Bu saatin artık boş, başka bir öğrenci rezervasyon yapabilir.")
      : "İptalin kaydedildi.";

    const [{ data: studentProfile }, teacherProfileRes] = await Promise.all([
      supabaseAdmin.from("profiles").select("email, name, timezone").eq("id", booking.student_id).maybeSingle(),
      isUuid(booking.teacher_id)
        ? supabaseAdmin.from("profiles").select("email, name, timezone").eq("id", booking.teacher_id).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    const teacherProfile = teacherProfileRes.data;

    const notifyStudent = cancelledBy !== "student";
    const notifyTeacher = cancelledBy !== "teacher";

    if (notifyStudent && studentProfile?.email) {
      await sendEmail(
        studentProfile.email,
        "Bir dersin iptal edildi - ARMUS",
        cancelledEmailHtml(
          studentProfile.name, shortDisplayName(booking.teacher_name),
          formatDateTimeLabel(lessonStart, studentProfile.timezone), studentNote,
        ),
      );
    }
    if (notifyTeacher && teacherProfile?.email) {
      await sendEmail(
        teacherProfile.email,
        "Bir dersin iptal edildi - ARMUS",
        cancelledEmailHtml(
          teacherProfile.name, booking.student_name,
          formatDateTimeLabel(lessonStart, teacherProfile.timezone), teacherNote,
        ),
      );
    }

    return jsonResponse({ ok: true, refunded, refundEligible, lateCancel });

  } catch (err) {
    console.error(err);
    return jsonResponse({ error: "Beklenmeyen bir hata oluştu." }, 500);
  }
});
