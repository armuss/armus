// ARMUS - permanently deletes the caller's own account (Apple Guideline
// 5.1.1(v): an app that supports account creation must let the user
// delete it from inside the app, not just deactivate it).
//
// Deleting the auth.users row cascades through every Postgres table on
// its own: profiles.id references auth.users(id) on delete cascade, and
// every other table (bookings, pending_payments, reviews, lesson_credits,
// conversations/messages, disputes, teacher_notes, vocab_entries,
// confidence_checkins, ...) references profiles(id) on delete cascade
// too - see schema.sql. But Storage objects (teacher-uploads,
// chat-attachments - both public buckets: any URL into them is servable
// to anyone, forever, with no ownership check on reads) live in a
// separate schema Postgres's cascade never reaches, and storage.objects.owner
// gets set to null once the user is gone rather than cascading - so those
// files have to be listed and removed explicitly, BEFORE the user is
// deleted (while `owner` can still be matched against their id), or a
// deleted user's photo, certificate, intro video, or chat attachments
// stay world-readable forever with no owner left to ever take them down.
//
// Note: this is a hard delete, on purpose - a teacher's past bookings
// with a student who deletes their account disappear along with them,
// same as the student's own history does. That's the expected shape of
// "delete my account", not a bug to work around here.
//
// The student's UPCOMING lessons go too, so their teachers are told: once
// the account is gone, every teacher who had a lesson still to come with
// this student gets an email listing those lessons (in the teacher's own
// time zone) and a push on their phone/browser (send-push-notification's
// "student_account_deleted"). The lessons are found before the delete,
// and the notices go out only after it worked. Best-effort: a failed
// email or push never stops the deletion.
//
// Secrets: the auto-injected SUPABASE_* ones, plus the ones the other
// email functions already use (all optional here - without them the
// account is still deleted, just without the teacher notices):
//   RESEND_API_KEY, TRIGGER_SECRET
//   EMAIL_FROM - defaults to "ARMUS <onboarding@resend.dev>"
//   SITE_URL - defaults to "https://armus.com.tr"

const OWNED_STORAGE_BUCKETS = ["teacher-uploads", "chat-attachments"];

import { createClient } from "npm:@supabase/supabase-js@2";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const TRIGGER_SECRET = Deno.env.get("TRIGGER_SECRET") ?? "";
const FROM_EMAIL = Deno.env.get("EMAIL_FROM") ?? "ARMUS <onboarding@resend.dev>";
const SITE_URL = (Deno.env.get("SITE_URL") ?? "https://armus.com.tr").replace(/\/$/, "");

const DAY_NAMES = ["Pazar", "Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi"];
const MONTH_NAMES = [
  "Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran",
  "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık",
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

// mirrors cancel-booking/index.ts's armusZonedTimeToUtc: a lesson's
// date + time in the teacher's zone -> the real instant
function zonedTimeToUtc(dateStr: string, timeStr: string, timeZone: string): Date {
  const guess = new Date(`${dateStr}T${timeStr}:00Z`);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || "Europe/Istanbul",
      hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(guess).map((p) => [p.type, p.value]),
  );
  const hour = parts.hour === "24" ? 0 : Number(parts.hour);
  const asIfUtc = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    hour, Number(parts.minute), Number(parts.second),
  );
  return new Date(guess.getTime() + (guess.getTime() - asIfUtc));
}

// "12 Aralık Cuma, 14:00" - lesson_date/lesson_time are already the
// teacher's own clock, so no conversion: only the weekday is worked out
function teacherWhenLabel(dateStr: string, timeStr: string) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${d} ${MONTH_NAMES[m - 1]} ${DAY_NAMES[weekday]}, ${String(timeStr).slice(0, 5)}`;
}

type UpcomingLesson = { teacher_id: string; student_name: string; lesson_date: string; lesson_time: string; duration_minutes: number; type: string };

function teacherEmailHtml(teacherName: string, studentName: string, lessons: UpcomingLesson[]) {
  const rows = lessons
    .map((l) => {
      const kind = l.type === "trial" ? "deneme dersi" : "ders";
      return `<li style="margin:0 0 6px;">${escapeHtml(teacherWhenLabel(l.lesson_date, l.lesson_time))} &middot; ${Number(l.duration_minutes) || 50} dk ${kind}</li>`;
    })
    .join("");
  return `
  <div style="background:#0d0d0f;padding:40px 20px;font-family:Arial,sans-serif;">
    <div style="max-width:440px;margin:0 auto;background:#1a1712;border:1px solid #2e2a22;border-radius:16px;padding:32px;">
      <div style="font-size:22px;font-weight:800;letter-spacing:-1px;background:linear-gradient(90deg,#e8c777,#b8860b);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:24px;text-align:center;">ARMUS</div>
      <p style="color:#f4f4f2;font-size:14px;margin:0 0 6px;">Merhaba ${escapeHtml(teacherName)},</p>
      <p style="color:#a3a3a6;font-size:13px;line-height:1.6;margin:0 0 10px;">
        Öğrencin <strong style="color:#f4f4f2;">${escapeHtml(studentName)}</strong> ARMUS hesabını sildi.
        Seninle planlanmış şu ${lessons.length === 1 ? "ders" : `${lessons.length} ders`} bu yüzden iptal oldu:
      </p>
      <ul style="color:#e8c777;font-size:13px;line-height:1.5;margin:0 0 14px;padding-left:18px;">${rows}</ul>
      <p style="color:#a3a3a6;font-size:12.5px;line-height:1.6;margin:0 0 22px;">
        Saatler senin saat diliminle. Bu saatler programında yeniden boş görünür ve başka öğrenciler rezerve edebilir.
        Bu iptaller senin aylık iptal hakkından düşmez.
      </p>
      <div style="text-align:center;">
        <a href="${SITE_URL}/dashboard.html?panel=bookings" style="display:inline-block;background:linear-gradient(90deg,#e8c777,#b8860b);color:#1c1c1e;font-size:14px;font-weight:700;padding:13px 26px;border-radius:12px;text-decoration:none;">Programımı Gör</a>
      </div>
    </div>
  </div>`;
}

async function sendEmail(to: string, subject: string, html: string) {
  if (!RESEND_API_KEY) return;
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

async function sendPush(teacherId: string, studentName: string, count: number) {
  if (!TRIGGER_SECRET) return;
  try {
    const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/send-push-notification`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-armus-trigger-secret": TRIGGER_SECRET },
      body: JSON.stringify({ type: "student_account_deleted", teacher_id: teacherId, student_name: studentName, count }),
    });
    if (!resp.ok) console.error("account-deleted push failed", resp.status, await resp.text());
  } catch (err) {
    console.error("account-deleted push threw", err);
  }
}

// the student's lessons that haven't ended yet, by teacher (only teachers
// with an account - the demo teachers have none)
async function upcomingLessonsByTeacher(supabaseAdmin: any, studentId: string) {
  const { data, error } = await supabaseAdmin
    .from("bookings")
    .select("teacher_id, student_name, lesson_date, lesson_time, teacher_timezone, duration_minutes, type")
    .eq("student_id", studentId)
    .eq("status", "confirmed");
  if (error) {
    console.error("listing upcoming lessons for deleted account failed", error);
    return new Map<string, UpcomingLesson[]>();
  }
  const now = Date.now();
  const byTeacher = new Map<string, UpcomingLesson[]>();
  for (const b of data || []) {
    if (!isUuid(b.teacher_id) || !b.lesson_date || !b.lesson_time) continue;
    const start = zonedTimeToUtc(b.lesson_date, String(b.lesson_time).slice(0, 5), b.teacher_timezone);
    const end = start.getTime() + (Number(b.duration_minutes) || 50) * 60000;
    if (end <= now) continue;
    const list = byTeacher.get(b.teacher_id) || [];
    list.push(b);
    byTeacher.set(b.teacher_id, list);
  }
  for (const list of byTeacher.values()) {
    list.sort((a, b) => `${a.lesson_date} ${a.lesson_time}`.localeCompare(`${b.lesson_date} ${b.lesson_time}`));
  }
  return byTeacher;
}

async function notifyTeachers(supabaseAdmin: any, byTeacher: Map<string, UpcomingLesson[]>) {
  if (!byTeacher.size) return;
  const { data: teachers } = await supabaseAdmin
    .from("profiles").select("id, name, email").in("id", [...byTeacher.keys()]);
  await Promise.all((teachers || []).map(async (t: { id: string; name: string; email: string }) => {
    const lessons = byTeacher.get(t.id) || [];
    if (!lessons.length) return;
    const studentName = lessons[0].student_name || "Bir öğrencin";
    const subject = lessons.length === 1
      ? `${studentName} hesabını sildi, bir dersin iptal oldu - ARMUS`
      : `${studentName} hesabını sildi, ${lessons.length} dersin iptal oldu - ARMUS`;
    await Promise.all([
      t.email ? sendEmail(t.email, subject, teacherEmailHtml(t.name || "", studentName, lessons)) : Promise.resolve(),
      sendPush(t.id, studentName, lessons.length),
    ]);
  }));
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

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // best-effort, and BEFORE deleting the user - storage.objects.owner
    // is only matchable against user.id while the user still exists.
    // A failure here is logged but never blocks the actual account
    // deletion (a storage hiccup shouldn't be why someone can't delete
    // their account).
    for (const bucket of OWNED_STORAGE_BUCKETS) {
      const { data: objects, error: listError } = await supabaseAdmin
        .schema("storage")
        .from("objects")
        .select("name")
        .eq("bucket_id", bucket)
        .eq("owner", user.id);

      if (listError) {
        console.error(`listing ${bucket} objects for deleted account failed`, listError);
        continue;
      }

      const paths = (objects || []).map((o: { name: string }) => o.name).filter(Boolean);
      if (paths.length === 0) continue;

      const { error: removeError } = await supabaseAdmin.storage.from(bucket).remove(paths);
      if (removeError) {
        console.error(`removing ${bucket} objects for deleted account failed`, removeError);
      }
    }

    // before the delete: the cascade takes the bookings with it
    const upcoming = await upcomingLessonsByTeacher(supabaseAdmin, user.id);

    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(user.id);
    if (deleteError) {
      console.error("account delete failed", deleteError);
      return jsonResponse({ error: "Hesap silinemedi. Lütfen tekrar dene." }, 500);
    }

    // after it worked: tell each teacher which lessons are off
    try {
      await notifyTeachers(supabaseAdmin, upcoming);
    } catch (err) {
      console.error("notifying teachers about a deleted account failed", err);
    }

    return jsonResponse({ ok: true });

  } catch (err) {
    console.error(err);
    return jsonResponse({ error: "Beklenmeyen bir hata oluştu." }, 500);
  }
});
