// ARMUS - emails each affected student when their lessons are cancelled
// by the system rather than by a person. Never called by the site
// itself. Two callers, each passing its own reason:
//   - "teacher_banned": a teacher's account was closed by the attendance
//     system (10 upheld no-shows), which cancels every one of that
//     teacher's upcoming lessons (migration_104.sql's
//     profiles_cancel_lessons_on_ban trigger). migration_110.sql also
//     passes teacher_id: students with unused package lessons with that
//     teacher are told they can get them refunded or move them to another
//     teacher (my-lessons.html) - in the lesson email, or in one of its
//     own when they had nothing booked.
//   - "teacher_no_show": an admin upheld a student's report that the
//     teacher never showed up, which cancels that lesson and gives it
//     back to the student (migration_106.sql's
//     handle_attendance_report_resolution)
//   - "teacher_deleted": a teacher deleted their own account
//     (delete-account, migration_141.sql's cancel_deleted_teacher_lessons:
//     their lessons still to come cancelled with a credit back). Passes
//     teacher_id too: students who hold package lessons or other lesson
//     credits with that teacher are told what they can do with them (in
//     the lesson email, or in one of its own)
//
// IMPORTANT: after deploying this function, go to its Settings and turn
// OFF "Verify JWT" (Enforce JWT Verification) - the trigger's HTTP call
// carries no Supabase auth token. The TRIGGER_SECRET header check below
// is what stops anyone else from calling it.
//
// Needs these secrets (already set for the other email functions):
//   RESEND_API_KEY
//   TRIGGER_SECRET
// Optional:
//   EMAIL_FROM - defaults to "ARMUS <onboarding@resend.dev>"
//   SITE_URL - defaults to "https://armus.com.tr"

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

function isUuid(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function escapeHtml(str: string) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// a teacher's full name is never shown to a student anywhere - same
// policy as cancel-booking's own emails (see armusShortDisplayName)
function shortDisplayName(fullName: string) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || "Öğretmen";
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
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

// mirrors cancel-booking/index.ts's armusZonedTimeToUtc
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

// mirrors cancel-booking/index.ts's formatDateTimeLabel - the lesson time
// in the STUDENT's own timezone, not the teacher's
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

function noteFor(reason: string, refunded: boolean) {
  if (reason === "teacher_deleted") {
    return refunded
      ? "Öğretmen ARMUS'tan ayrıldı (hesabını sildi), bu yüzden bu öğretmenle derslerine devam edemezsin ve bu ders iptal edildi. Ders, ders hakkı olarak bakiyene geri eklendi: başka bir öğretmenle deneme dersi için kullanabilir ya da en geç 30 gün içinde \"Derslerim\" sayfasından kartına iade ettirebilirsin."
      : "Öğretmen ARMUS'tan ayrıldı (hesabını sildi), bu yüzden bu öğretmenle derslerine devam edemezsin ve bu ders iptal edildi.";
  }
  if (reason === "teacher_banned") {
    // the credit is tied to this teacher, and they can't be booked
    // anymore - so in practice it covers a trial lesson with someone
    // else (create-payment's own credit rules). Saying so plainly beats
    // a generic "you got a credit" the student then can't use the way
    // they'd expect.
    return refunded
      ? "Öğretmenin hesabı kapatıldığı için bu ders iptal edildi. Bu ders için bir ders hakkı kazandın - başka bir öğretmenle deneme dersi almak için kullanabilirsin."
      : "Öğretmenin hesabı kapatıldığı için bu ders iptal edildi.";
  }
  if (reason === "teacher_no_show") {
    return refunded
      ? "Öğretmenin bu derse gelmediği doğrulandı. Ders, ders hakkı olarak bakiyene geri eklendi - aynı öğretmenle ya da başka bir öğretmenle deneme dersi için kullanabilirsin."
      : "Öğretmenin bu derse gelmediği doğrulandı.";
  }
  return refunded
    ? "Bu ders iptal edildi. Bu ders için bir ders hakkı kazandın."
    : "Bu ders iptal edildi.";
}

const PACKAGE_NOTE = "Paketinden kalan dersler için \"Derslerim\" sayfasından para iadesi isteyebilir ya da paketini başka bir öğretmene aktarabilirsin.";
// teacher_deleted: credits that aren't package lessons (from a cancelled
// lesson, a payment issue) - stuck with a teacher who's gone
const OTHER_CREDITS_NOTE = "Bu öğretmenle kalan diğer ders haklarını başka bir öğretmenle deneme dersi için kullanabilir ya da en geç 30 gün içinde \"Derslerim\" sayfasından kartına iade ettirebilirsin.";

function packageEmailHtml(recipientName: string, teacherName: string, lessons: number, otherCredits = 0) {
  const left = [
    lessons ? `paketinden <strong style="color:#e8c777;">${lessons} dersin</strong>` : "",
    otherCredits ? `<strong style="color:#e8c777;">${otherCredits} ders hakkın</strong>` : "",
  ].filter(Boolean).join(" ve ");
  const notes = [lessons ? PACKAGE_NOTE : "", otherCredits ? OTHER_CREDITS_NOTE : ""].filter(Boolean).join(" ");
  return `
  <div style="background:#0d0d0f;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:440px;margin:0 auto;background:#1a1712;border:1px solid #2e2a22;border-radius:16px;padding:32px;text-align:center;">
      <div style="font-size:22px;font-weight:800;letter-spacing:-1px;background:linear-gradient(90deg,#e8c777,#b8860b);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:24px;">ARMUS</div>
      <p style="color:#f4f4f2;font-size:14px;margin:0 0 6px;">Merhaba ${escapeHtml(recipientName)},</p>
      <p style="color:#a3a3a6;font-size:13px;line-height:1.6;margin:0 0 10px;">
        <strong style="color:#f4f4f2;">${escapeHtml(teacherName)}</strong> artık ARMUS'ta ders vermiyor.
        Bu öğretmenle ${left} kaldı.
      </p>
      <p style="color:#a3a3a6;font-size:12.5px;line-height:1.6;margin:0 0 22px;">${escapeHtml(notes)}</p>
      <a href="${SITE_URL}/my-lessons.html" style="display:inline-block;background:linear-gradient(90deg,#e8c777,#b8860b);color:#1c1c1e;font-size:14px;font-weight:700;padding:13px 26px;border-radius:12px;text-decoration:none;">Derslerimi Gör</a>
    </div>
  </div>`;
}

function subjectFor(reason: string) {
  if (reason === "teacher_deleted") return "Öğretmenin ARMUS'tan ayrıldı - ARMUS";
  return reason === "teacher_no_show"
    ? "Dersin iade edildi - ARMUS"
    : "Bir dersin iptal edildi - ARMUS";
}

// The html is built inside the try as well: one student's odd data must
// not keep everyone after them from hearing about their lesson
async function sendEmail(to: string, subject: string, buildHtml: () => string) {
  try {
    const html = buildHtml();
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

Deno.serve(async (req) => {
  try {
    if (!TRIGGER_SECRET || req.headers.get("x-armus-trigger-secret") !== TRIGGER_SECRET) {
      return new Response("unauthorized", { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const bookingIds = Array.isArray(body.booking_ids) ? body.booking_ids.filter(isUuid).slice(0, 500) : [];
    const reason = typeof body.reason === "string" ? body.reason : "";
    // a teacher who can't teach anymore: banned, or their account deleted
    const departedTeacherId = (reason === "teacher_banned" || reason === "teacher_deleted") && isUuid(body.teacher_id) ? body.teacher_id : null;
    if (!bookingIds.length && !departedTeacherId) {
      return new Response("missing booking_ids", { status: 400 });
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: bookings } = bookingIds.length
      ? await supabaseAdmin
          .from("bookings")
          .select("id, student_id, teacher_name, lesson_date, lesson_time, teacher_timezone, status, refunded")
          .in("id", bookingIds)
      : { data: [] };

    // only ever email about a booking that really is cancelled - a stale or
    // replayed call can never tell a student their still-live lesson is off
    const cancelled = (bookings || []).filter((b) => b.status === "cancelled");

    // unused package lessons (and, for a deleted teacher, other credits)
    // with a teacher who really is gone now: banned, or no account left
    const packageLessonsByStudent = new Map<string, { lessons: number; other: number; teacherName: string }>();
    if (departedTeacherId) {
      const { data: teacher } = await supabaseAdmin
        .from("profiles")
        .select("is_banned")
        .eq("id", departedTeacherId)
        .maybeSingle();
      const gone = reason === "teacher_deleted" ? !teacher : !!teacher?.is_banned;
      if (gone) {
        const cancelledIds = new Set(cancelled.map((b) => b.id));
        let query = supabaseAdmin
          .from("lesson_credits")
          .select("student_id, teacher_name, source, source_booking_id")
          .eq("teacher_id", departedTeacherId)
          .eq("status", "available");
        if (reason !== "teacher_deleted") query = query.eq("source", "package");
        const { data: credits } = await query;
        for (const c of credits || []) {
          // a credit from a lesson cancelled just now is in that lesson's email
          if (c.source !== "package" && cancelledIds.has(c.source_booking_id)) continue;
          const entry = packageLessonsByStudent.get(c.student_id) || { lessons: 0, other: 0, teacherName: c.teacher_name };
          if (c.source === "package") entry.lessons += 1;
          else entry.other += 1;
          packageLessonsByStudent.set(c.student_id, entry);
        }
      }
    }

    if (!cancelled.length && !packageLessonsByStudent.size) return new Response("skip", { status: 200 });

    const studentIds = [...new Set([...cancelled.map((b) => b.student_id), ...packageLessonsByStudent.keys()])];
    const { data: students } = await supabaseAdmin
      .from("profiles")
      .select("id, email, name, timezone")
      .in("id", studentIds);
    const studentById = new Map((students || []).map((s) => [s.id, s]));

    const toldAboutPackage = new Set<string>();
    for (const b of cancelled) {
      const student = studentById.get(b.student_id);
      if (!student?.email) continue;
      const lessonStart = armusZonedTimeToUtc(b.lesson_date, b.lesson_time, b.teacher_timezone);
      let note = noteFor(reason, !!b.refunded);
      const left = packageLessonsByStudent.get(b.student_id);
      if (left) {
        if (left.lessons) note += " " + PACKAGE_NOTE;
        if (left.other) note += " " + OTHER_CREDITS_NOTE;
        toldAboutPackage.add(b.student_id);
      }
      await sendEmail(
        student.email,
        subjectFor(reason),
        () => cancelledEmailHtml(
          student.name,
          shortDisplayName(b.teacher_name),
          formatDateTimeLabel(lessonStart, student.timezone),
          note,
        ),
      );
    }

    for (const [studentId, entry] of packageLessonsByStudent) {
      if (toldAboutPackage.has(studentId)) continue;
      const student = studentById.get(studentId);
      if (!student?.email) continue;
      await sendEmail(
        student.email,
        reason === "teacher_deleted" ? subjectFor(reason) : "Paket derslerin hakkında - ARMUS",
        () => packageEmailHtml(student.name, shortDisplayName(entry.teacherName), entry.lessons, entry.other),
      );
    }

    return new Response("sent", { status: 200 });

  } catch (err) {
    console.error(err);
    return new Response("error", { status: 500 });
  }
});
