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
// The other side of the account's lessons (migration_141.sql), before
// the delete (a teacher's own lessons as a student are handled too):
//   - a student: their lessons stay with their teachers as "Silinmiş
//     hesap" (a teacher's earnings are worked out from their bookings).
//     One still to come is the student's own cancellation - under 12
//     hours to go a late one, so a regular lesson is paid to the teacher
//     as with any late cancellation; otherwise a plain one, the slot free
//     again (close_deleted_student_lessons). Once the account is gone,
//     every teacher who had a lesson still to come with this student gets
//     an email listing them (in the teacher's own time zone, the paid ones
//     marked) and a push (send-push-notification "student_account_deleted").
//   - a teacher: their students' lessons still to come are cancelled with
//     a lesson credit back, like a banned teacher's
//     (cancel_deleted_teacher_lessons); once the account is gone the
//     students are emailed (notify-lessons-cancelled "teacher_deleted"),
//     including those who only hold credits or package lessons with them.
// If that step fails the account isn't deleted (a lesson must never stay
// booked with someone who's gone); the notices are best-effort.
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

// mirrors cancel-booking/index.ts's armusZonedTimeToUtc: a lesson's
// date + time in the teacher's zone -> the real instant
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

// "12 Aralık Cuma, 14:00" - lesson_date/lesson_time are already the
// teacher's own clock, so no conversion: only the weekday is worked out
function teacherWhenLabel(dateStr: string, timeStr: string) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${d} ${MONTH_NAMES[m - 1]} ${DAY_NAMES[weekday]}, ${String(timeStr).slice(0, 5)}`;
}

type UpcomingLesson = { teacher_id: string; student_name: string; lesson_date: string; lesson_time: string; duration_minutes: number; type: string; late?: boolean };

function teacherEmailHtml(teacherName: string, studentName: string, lessons: UpcomingLesson[]) {
  const rows = lessons
    .map((l) => {
      const kind = l.type === "trial" ? "deneme dersi" : "ders";
      const paid = l.late && l.type === "lesson" ? ` &middot; <span style="color:#f4f4f2;">ücreti sana ödenir</span>` : "";
      return `<li style="margin:0 0 6px;">${escapeHtml(teacherWhenLabel(l.lesson_date, l.lesson_time))} &middot; ${Number(l.duration_minutes) || 50} dk ${kind}${paid}</li>`;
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
        Saatler senin saat diliminle. Derse 12 saatten az kalmışsa bu, öğrencinin geç iptali sayılır: normal dersin ücreti,
        ders saati geçince kazancına eklenir. Diğer saatler programında yeniden boş görünür ve başka öğrenciler rezerve edebilir.
        Bu iptaller senin aylık iptal hakkından düşmez; daha önce yaptığın dersler de kazancında kalır.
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
    // close_deleted_student_lessons' line: under 12 hours to go is late
    list.push({ ...b, late: start.getTime() <= now + 12 * 3600000 });
    byTeacher.set(b.teacher_id, list);
  }
  for (const list of byTeacher.values()) {
    list.sort((a, b) => `${a.lesson_date} ${a.lesson_time}`.localeCompare(`${b.lesson_date} ${b.lesson_time}`));
  }
  return byTeacher;
}

// a teacher's account: tell their students (notify-lessons-cancelled reads
// the cancelled lessons and the credits left with this teacher)
async function notifyStudentsOfDeletedTeacher(teacherId: string, bookingIds: string[]) {
  if (!TRIGGER_SECRET) return;
  try {
    const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/notify-lessons-cancelled`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-armus-trigger-secret": TRIGGER_SECRET },
      body: JSON.stringify({ booking_ids: bookingIds, reason: "teacher_deleted", teacher_id: teacherId }),
    });
    if (!resp.ok) console.error("deleted-teacher notice failed", resp.status, await resp.text());
  } catch (err) {
    console.error("deleted-teacher notice threw", err);
  }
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
      ? `${studentName} hesabını sildi, bir dersin iptal oldu | ARMUS`
      : `${studentName} hesabını sildi, ${lessons.length} dersin iptal oldu | ARMUS`;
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

    const { data: me } = await supabaseAdmin
      .from("profiles")
      .select("role, is_banned, account_locked")
      .eq("id", user.id)
      .maybeSingle();
    const isTeacher = me?.role === "teacher";

    // a closed or chargeback-locked account isn't deleted from here: that
    // would wipe the payment and attendance records ARMUS needs, and free
    // the email for a fresh sign-up - support handles it
    if (me?.is_banned || me?.account_locked) {
      return jsonResponse({ error: "Hesabın kapatıldı ya da kilitlendi; silme talebin için bize ulaş." }, 403);
    }

    // a card page opened moments ago can still be paid: the money would
    // arrive for an account that no longer exists. The reconcile run
    // settles or expires every such page within the hour.
    const { count: openPayments } = await supabaseAdmin
      .from("pending_payments")
      .select("id", { count: "exact", head: true })
      .eq("student_id", user.id)
      .in("status", ["pending", "processing"])
      .gte("created_at", new Date(Date.now() - 35 * 60_000).toISOString());
    if (openPayments) {
      return jsonResponse({ error: "Tamamlanmamış bir ödeme sayfan var. Ödeme kapandıktan sonra (yaklaşık yarım saat) hesabını silebilirsin." }, 409);
    }

    // the files to remove are listed now, while storage.objects.owner still
    // matches - and removed only once the account is really gone (removing
    // them first left a teacher whose deletion then failed with no photo,
    // video or certificate). list_owned_storage_objects (migration_142.sql):
    // the storage schema isn't reachable through the API from here.
    const { data: ownedFiles, error: listError } = await supabaseAdmin.rpc("list_owned_storage_objects", { p_owner: user.id });
    if (listError) console.error("listing the deleted account's files failed", listError);

    // before the delete (migration_141.sql): the other side of the lessons.
    // A teacher can have lessons as a student too (with another teacher).
    let cancelledForStudents: string[] = [];
    if (isTeacher) {
      const { data: ids, error } = await supabaseAdmin.rpc("cancel_deleted_teacher_lessons", { p_teacher_id: user.id });
      if (error) {
        console.error("cancelling a deleted teacher's lessons failed", error);
        return jsonResponse({ error: "Hesap silinemedi. Lütfen tekrar dene." }, 500);
      }
      cancelledForStudents = Array.isArray(ids) ? ids : [];
    }
    const upcoming = await upcomingLessonsByTeacher(supabaseAdmin, user.id);
    {
      const { error } = await supabaseAdmin.rpc("close_deleted_student_lessons", { p_student_id: user.id });
      if (error) {
        console.error("closing a deleted student's lessons failed", error);
        return jsonResponse({ error: "Hesap silinemedi. Lütfen tekrar dene." }, 500);
      }
    }

    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(user.id);
    if (deleteError) {
      console.error("account delete failed", deleteError);
      return jsonResponse({ error: "Hesap silinemedi. Lütfen tekrar dene." }, 500);
    }

    // after it worked: the files, then tell the other side
    for (const bucket of OWNED_STORAGE_BUCKETS) {
      const paths = (Array.isArray(ownedFiles) ? ownedFiles : [])
        .filter((o: { bucket_id: string; name: string }) => o.bucket_id === bucket && o.name)
        .map((o: { name: string }) => o.name);
      for (let i = 0; i < paths.length; i += 100) {
        const { error: removeError } = await supabaseAdmin.storage.from(bucket).remove(paths.slice(i, i + 100));
        if (removeError) console.error(`removing ${bucket} objects for deleted account failed`, removeError);
      }
    }
    try {
      if (isTeacher) await notifyStudentsOfDeletedTeacher(user.id, cancelledForStudents);
      await notifyTeachers(supabaseAdmin, upcoming);
    } catch (err) {
      console.error("notifying about a deleted account failed", err);
    }

    return jsonResponse({ ok: true });

  } catch (err) {
    console.error(err);
    return jsonResponse({ error: "Beklenmeyen bir hata oluştu." }, 500);
  }
});
