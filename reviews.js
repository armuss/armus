/*
 * ARMUS - reviews backed by Supabase.
 * A student can review a teacher once their booking's date has passed.
 * Self-contained - no other ARMUS script needs to load before this one,
 * other than supabase-config.js for the armusSupabase client.
 */

// Returns the new review record on success, or false if saving failed.
async function armusAddReview(review) {

  const { data, error } = await armusSupabase
    .from("reviews")
    .insert({
      booking_id: review.bookingId,
      teacher_id: review.teacherId,
      student_id: review.studentId,
      student_name: review.studentName,
      stars: review.stars,
      comment: review.text || null,
    })
    .select()
    .single();

  if (error) return false;
  return armusMapReviewRow(data);
}

// masked_reviews (migration_67.sql), not the raw reviews table - it
// masks the reviewing student's real name the same way masked_profiles
// masks a teacher's, for every caller except the reviewer themselves,
// the reviewed teacher, or an admin (all of whom the view still shows
// the real name to).
async function armusGetReviewsForTeacher(teacherId) {

  const { data, error } = await armusSupabase
    .from("masked_reviews")
    .select("*")
    .eq("teacher_id", teacherId)
    .order("created_at", { ascending: false });

  if (error) return [];
  return data.map(armusMapReviewRow);
}

async function armusGetReviewForBooking(bookingId) {

  const { data, error } = await armusSupabase
    .from("reviews")
    .select("*")
    .eq("booking_id", bookingId)
    .maybeSingle();

  if (error || !data) return null;
  return armusMapReviewRow(data);
}

function armusMapReviewRow(row) {
  return {
    id: row.id,
    bookingId: row.booking_id,
    teacherId: row.teacher_id,
    studentId: row.student_id,
    studentName: row.student_name,
    stars: row.stars,
    text: row.comment || "",
    createdAt: row.created_at,
  };
}

// "Mehmet Kaya" -> "Mehmet K."
function armusFormatReviewerName(fullName) {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length < 2) return parts[0] || "Öğrenci";
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

// A booking counts as "past" once its lesson has actually finished
// (start + lesson length) - used everywhere from review eligibility to
// "completed lessons" counts/badges/earnings across the site.
//
// booking.date/booking.time are wall-clock in the TEACHER's own
// timezone (migration_37.sql), not the viewer's and not UTC. This used
// to compare booking.date directly against today's date in UTC
// (new Date().toISOString().slice(0, 10)) - two different frames that
// can legitimately disagree by a day depending on where the teacher and
// viewer actually are and what time of day it is, the same way the
// join-window logic (armusCanJoinLessonNow, bookings.js) would be wrong
// if it did the same. Falls back to that old, less precise behavior
// only if bookings.js's zoned-time helper isn't loaded on this page.
function armusIsBookingPast(booking) {
  if (typeof armusZonedTimeToUtc !== "function") {
    const todayKey = new Date().toISOString().slice(0, 10);
    return booking.date < todayKey;
  }
  const start = armusZonedTimeToUtc(booking.date, booking.time, booking.teacherTimezone || "Europe/Istanbul");
  const lessonMinutes = typeof armusLessonMinutes === "function" ? armusLessonMinutes(booking) : 50;
  const end = new Date(start.getTime() + lessonMinutes * 60000);
  return end.getTime() < Date.now();
}

// ---- six short questions after a student's first lesson with a teacher
// (migration_134.sql, first_lesson_feedback) - the same ones the app asks
// (mobile/lib/firstLessonFeedback.ts). The teacher's profile shows only
// the totals, from 3 students up (teacher_first_lesson_feedback).

const ARMUS_FIRST_LESSON_QUESTIONS = [
  { key: "corrected_mistakes", i18n: "firstLesson.qMistakes", tr: "Hatalarını düzeltti mi?" },
  { key: "asked_goals", i18n: "firstLesson.qGoals", tr: "Hedeflerini sordu mu?" },
  { key: "taught_new", i18n: "firstLesson.qNew", tr: "Yeni bir şey öğrendin mi?" },
  { key: "gave_speaking_time", i18n: "firstLesson.qSpeaking", tr: "Konuşman için yeterince zaman tanıdı mı?" },
  { key: "fit_level", i18n: "firstLesson.qLevel", tr: "Ders seviyene uygun muydu?" },
  { key: "explained_clearly", i18n: "firstLesson.qClear", tr: "Konuları net anlattı mı?" },
];

// asked for up to 30 days after the lesson (the database refuses later)
const ARMUS_FIRST_LESSON_ASK_MS = 30 * 24 * 3600000;

// "2026-11-30 18:00" - the order the database compares lessons in
function armusLessonStartKey(b) {
  return `${b.date} ${b.time}`;
}

// started, not more than 30 days ago, not cancelled, no upheld "the teacher didn't come"
function armusFirstLessonAskable(booking) {
  if (booking.status === "cancelled" || booking.teacherNoShow) return false;
  if (typeof armusZonedTimeToUtc !== "function") return false;
  const start = armusZonedTimeToUtc(booking.date, booking.time, booking.teacherTimezone || "Europe/Istanbul").getTime();
  const now = Date.now();
  return start <= now && start > now - ARMUS_FIRST_LESSON_ASK_MS;
}

// the teachers this student already answered about; null when that can't
// be read (no connection, or migration_134.sql not run yet) - then nothing is asked
async function armusAnsweredFirstLessonTeachers(studentId) {
  const { data, error } = await armusSupabase.from("first_lesson_feedback").select("teacher_id").eq("student_id", studentId);
  if (error || !data) return null;
  return new Set(data.map(r => String(r.teacher_id)));
}

// my-lessons.html: among all the student's bookings, the first lesson with
// each teacher whose questions are still to be answered
function armusFirstLessonBookingsToAsk(bookings, answeredTeachers) {
  if (!answeredTeachers) return new Set();
  const first = new Map();
  bookings.forEach(b => {
    if (b.status === "cancelled") return;
    const seen = first.get(b.teacherId);
    if (!seen || armusLessonStartKey(b) < armusLessonStartKey(seen)) first.set(b.teacherId, b);
  });
  return new Set([...first.values()]
    .filter(b => armusFirstLessonAskable(b) && !answeredTeachers.has(String(b.teacherId)))
    .map(b => b.id));
}

// class.html, when the student leaves: ask about this lesson?
async function armusShouldAskFirstLesson(booking, studentId) {
  if (!armusFirstLessonAskable(booking)) return false;
  const [answered, others] = await Promise.all([
    armusAnsweredFirstLessonTeachers(studentId),
    armusSupabase.from("bookings").select("id, lesson_date, lesson_time, status").eq("student_id", studentId).eq("teacher_id", booking.teacherId),
  ]);
  if (!answered || answered.has(String(booking.teacherId))) return false;
  if (others.error || !others.data) return false;
  const mine = armusLessonStartKey(booking);
  return !others.data.some(b => b.id !== booking.id && b.status !== "cancelled" && `${b.lesson_date} ${b.lesson_time}` < mine);
}

// true when saved (already saved from another device counts)
async function armusSubmitFirstLessonFeedback(booking, studentId, answers) {
  const row = { booking_id: booking.id, teacher_id: booking.teacherId, student_id: studentId };
  ARMUS_FIRST_LESSON_QUESTIONS.forEach(q => { row[q.key] = q.key in answers ? answers[q.key] : null; });
  const { error } = await armusSupabase.from("first_lesson_feedback").insert(row);
  return !error || error.code === "23505";
}

function armusEnsureFirstLessonStyles() {
  if (document.getElementById("armusFirstLessonStyles")) return;
  const style = document.createElement("style");
  style.id = "armusFirstLessonStyles";
  style.textContent = `
    .flq-note { font-size: 13px; line-height: 1.5; color: var(--armus-muted, #6e6e73); margin: 4px 0 14px; }
    .flq-list { display: grid; gap: 12px; }
    .flq-row { display: grid; gap: 7px; }
    .flq-q { font-size: 14.5px; font-weight: 600; color: var(--armus-ink, #141416); }
    .flq-choices { display: flex; gap: 8px; }
    .flq-choices button { flex: 1; height: 38px; border-radius: 10px; border: 1.5px solid #dcdce0; background: #fff; color: #141416; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; }
    .flq-choices button[aria-pressed="true"][data-v="1"] { background: #1f5f5b; border-color: #1f5f5b; color: #fff; }
    .flq-choices button[aria-pressed="true"][data-v="0"] { background: #141416; border-color: #141416; color: #fff; }
    .flq-choices button:focus-visible { outline: 3px solid #2b3a7c; outline-offset: 2px; }
    .flq-card { margin-top: 12px; padding: 14px; border-radius: 14px; background: #f4f2f0; }
    .flq-card h4 { margin: 0; font-size: 15.5px; }
    .flq-send { margin-top: 14px; }
    .flq-prompt { margin-top: 10px; background: none; border: 0; padding: 0; font: inherit; font-size: 13.5px; font-weight: 700; color: var(--armus-red, #8c1c24); cursor: pointer; }
    .flq-thanks { margin-top: 10px; font-size: 13px; font-weight: 600; color: #1f5f5b; }
  `;
  document.head.appendChild(style);
}

// The six questions as a form: each "Evet" / "Hayır", a second click
// clears it. answers() gives only the ones answered.
function armusBuildFirstLessonForm() {
  armusEnsureFirstLessonStyles();
  const answers = {};
  const el = document.createElement("div");
  el.innerHTML = `
    <p class="flq-note">${armusEscapeHtml(armusT("firstLesson.note", "6 kısa soru. Cevapların isimsizdir; öğretmenin profilinde yalnızca toplamlar görünür."))}</p>
    <div class="flq-list">
      ${ARMUS_FIRST_LESSON_QUESTIONS.map(q => `
        <div class="flq-row" data-key="${q.key}">
          <span class="flq-q">${armusEscapeHtml(armusT(q.i18n, q.tr))}</span>
          <div class="flq-choices" role="group" aria-label="${armusEscapeHtml(armusT(q.i18n, q.tr))}">
            <button type="button" data-v="1" aria-pressed="false">${armusEscapeHtml(armusT("firstLesson.yes", "Evet"))}</button>
            <button type="button" data-v="0" aria-pressed="false">${armusEscapeHtml(armusT("firstLesson.no", "Hayır"))}</button>
          </div>
        </div>`).join("")}
    </div>
  `;
  el.querySelectorAll(".flq-row").forEach(row => {
    const key = row.dataset.key;
    row.querySelectorAll("button").forEach(btn => {
      btn.addEventListener("click", () => {
        const value = btn.dataset.v === "1";
        if (answers[key] === value) delete answers[key];
        else answers[key] = value;
        row.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(key in answers && answers[key] === (b.dataset.v === "1"))));
      });
    });
  });
  return { el, answers: () => ({ ...answers }) };
}

// my-lessons.html: the questions in a lesson's card - a link first, the
// form once opened, a thank-you once sent
function armusBuildFirstLessonBlock(booking, studentId) {
  armusEnsureFirstLessonStyles();
  const wrap = document.createElement("div");
  const prompt = document.createElement("button");
  prompt.type = "button";
  prompt.className = "flq-prompt";
  prompt.textContent = armusT("firstLesson.prompt", "İlk dersin hakkında 6 kısa soru →");
  wrap.appendChild(prompt);
  prompt.addEventListener("click", () => {
    const form = armusBuildFirstLessonForm();
    const card = document.createElement("div");
    card.className = "flq-card";
    const title = document.createElement("h4");
    title.textContent = armusT("firstLesson.title", "{name} ile ilk dersin").replace("{name}", armusShortDisplayName(booking.teacherName));
    const send = document.createElement("button");
    send.type = "button";
    send.className = "review-submit-btn flq-send";
    send.textContent = armusT("contact.submit", "Gönder");
    send.addEventListener("click", async () => {
      const answers = form.answers();
      if (!Object.keys(answers).length) {
        alert(armusT("firstLesson.pickOne", "En az bir soruyu cevapla."));
        return;
      }
      send.disabled = true;
      const ok = await armusSubmitFirstLessonFeedback(booking, studentId, answers);
      if (!ok) {
        alert(armusT("firstLesson.failed", "Cevapların kaydedilemedi. Lütfen tekrar dene."));
        send.disabled = false;
        return;
      }
      wrap.innerHTML = `<div class="flq-thanks">${armusEscapeHtml(armusT("firstLesson.thanks", "✓ Cevapların için teşekkürler"))}</div>`;
    });
    card.append(title, form.el, send);
    prompt.replaceWith(card);
  });
  return wrap;
}
