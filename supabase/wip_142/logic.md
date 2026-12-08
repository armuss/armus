# ARMUS audit: business logic and privacy (LOGIC)

Scope: DB (live = migrations in order, without 130/131), edge functions, website, app. Payments and credit pricing are out of scope; they come up here only where a logic rule depends on them.

Note: while this audit was running, the working tree had uncommitted edits by someone else (bookings.js and nine edge functions: a new two-pass `zonedTimeToUtc` DST fix, plus tests). Line numbers for those files are taken from the working tree as it was when read. None of the findings below depends on those edits.

## Findings

### LOGIC-1: A review can be posted before the lesson happens and survives a free cancellation, so one credit buys unlimited fake reviews of any teacher
- Severity / confidence: high / high
- Where: supabase/migration_83.sql:22-35 (live `reviews_insert_own_student`); supabase/functions/cancel-booking/index.ts:234, 270-282, 317-324; supabase/functions/create-payment/index.ts:447-455 (rate limit counts only pending_payments) and 632-727 (credit-covered booking path); supabase/migration_112.sql:1100-1154 (`refund_booking_to_credit` gives the same credit back); supabase/migration_94.sql (an email to the teacher for each review)
- Problem: The only time check in the policy is the calendar date:
  ```sql
  and b.status <> 'cancelled'
  and b.lesson_date <= (now() at time zone b.teacher_timezone)::date
  ```
  A lesson later today already counts as past, and nothing removes a review when its booking is cancelled afterwards. When a student cancels 12 or more hours ahead, cancel-booking gives the same credit back as available (`refund_booking_to_credit`, else-branch). Credit-covered bookings write no `pending_payments` row, so the 30-per-hour limit in create-payment never applies to them. A credit from any teacher covers a **trial** with any other teacher (`creditCoverage`: `!sameTeacher && type === "trial"`), and a trial cancelled in time does not count as "taken" (`has_taken_trial`), so the same trial can be booked again and again. `booking_id` is unique on reviews, but every loop creates a new booking.
- Scenario: At 08:00 teacher time, a student with one lesson credit books (credit-covered, no card) a 25-minute trial with teacher X at 21:00 the same day. They insert a 1-star or 5-star review straight through PostgREST (the policy passes because lesson_date is today), then call cancel-booking 13 hours ahead. The credit comes back. They repeat this with a new booking id each time, posting any number of reviews on any teacher's profile. This shifts `teacher_review_stats` (marketplace rating and count), and each review emails the teacher. A teacher with a second student account can do the same for themselves after paying once.
- Fix: Allow a review only after the lesson has ended, only on a booking that is still confirmed, and not when a no-show is pending or upheld. Also stop one student's reviews from piling up, either with one review per student and teacher or by averaging per student:
  ```sql
  drop policy if exists "reviews_insert_own_student" on reviews;
  create policy "reviews_insert_own_student" on reviews for insert with check (
    auth.uid() = student_id
    and student_name = (select p.name from profiles p where p.id = auth.uid())
    and exists (
      select 1 from bookings b
      where b.id = booking_id
        and b.student_id = auth.uid()
        and b.teacher_id = reviews.teacher_id
        and b.status = 'confirmed'
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
            + make_interval(mins => b.duration_minutes) <= now()
        and not exists (select 1 from attendance_reports r
                        where r.booking_id = b.id and r.type = 'no_show' and r.status <> 'dismissed')
    )
  );
  -- optional: one review per student per teacher (dedupe existing rows first)
  -- create unique index reviews_one_per_pair on reviews (student_id, teacher_id);
  ```
  Then clean up existing data: list (and remove after review) reviews whose booking is now `status = 'cancelled'` with `cancelled_by = 'student' and not late_cancel`.

### LOGIC-2: The referral reward is paid when a booking is inserted and never taken back, so fake friends earn free lessons at no net cost
- Severity / confidence: high / high
- Where: supabase/migration_110.sql:286-320 (`armus_reward_referral_on_first_real_booking`, an AFTER INSERT trigger on bookings); supabase/migration_71.sql:87-90 (`referrals_insert_self`: only `auth.uid() = referred_id`); supabase/functions/package-credits/index.ts:276-296 (package withdrawal checks only that every credit is `available`)
- Problem: The referrer gets a lesson credit worth `new.price`, tied to the friend's teacher, as soon as the friend's first non-trial booking row is **inserted**. Nothing checks that the lesson is ever held, and nothing revokes the credit when the booking is cancelled and refunded. A referral row can be filed by any account for any referrer.
- Scenario: User A makes account B and files `referrals(referrer_id=A, referred_id=B)`. B buys a 1-lesson package with an expensive teacher (quantity 1 is accepted by create-payment), books a regular lesson with the package credit, and the trigger gives A a credit worth the full price. B cancels 12 or more hours ahead, and the package credit goes back to `available`. Within 14 days B uses the package "withdraw" action, which passes because every credit is available, and gets the full amount back on the card. B's net cost is zero, and A has a free lesson that ARMUS pays the teacher for. This repeats with every new email and card. Even without the withdrawal step, B keeps their own credit and A still gets the reward.
- Fix: Pay the reward only once the friend's first paid regular lesson has actually happened. Replace the insert trigger with a scheduled function:
  ```sql
  drop trigger if exists armus_reward_referral on bookings;
  create or replace function public.reward_held_referrals() returns integer
  language plpgsql security definer set search_path = public as $$
  declare r record; n int := 0;
  begin
    for r in
      select ref.id as ref_id, ref.referrer_id, b.id as booking_id, b.teacher_id, b.teacher_name, b.price
      from referrals ref
      join lateral (
        select * from bookings b
        where b.student_id = ref.referred_id and b.type = 'lesson' and b.status = 'confirmed'
          and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone)
              + make_interval(mins => b.duration_minutes) + interval '24 hours' < now()
          and not exists (select 1 from attendance_reports a where a.booking_id = b.id and a.status <> 'dismissed')
        order by b.lesson_date, b.lesson_time limit 1
      ) b on true
      where ref.status = 'pending'
    loop
      update referrals set status = 'rewarded', rewarded_at = now(), rewarded_booking_id = r.booking_id
       where id = r.ref_id and status = 'pending';
      if found then
        insert into lesson_credits (student_id, teacher_id, teacher_name, source_booking_id, value, source)
        values (r.referrer_id, r.teacher_id, r.teacher_name, r.booking_id, r.price, 'referral');
        n := n + 1;
      end if;
    end loop;
    return n;
  end $$;
  revoke all on function public.reward_held_referrals() from public, anon, authenticated;
  -- add "select public.reward_held_referrals();" to the armus-daily-policies cron job
  ```
  Also allow a referral row only for an account created in the last few days with no earlier bookings (a `with check` on `profiles.created_at > now() - interval '3 days'`).

### LOGIC-3: Demo teachers with made-up ratings and reviews are listed as real and can be booked for real money
- Severity / confidence: high / medium. The code path is certain; whether staff quietly teach these bookings is not known.
- Where: teachers-data.js:8-27 (`sarah`: `rating: 4.9, reviewCount: 127, completedLessons: "1,240"`, written-in reviews); teachers.html:1286 (`TEACHERS.forEach(addTeacherCard)`); marketplace.js:231 (`TEACHERS.concat(...)`); mobile/lib/teachers.ts:231, 248; supabase/functions/create-payment/index.ts:467-489 (`DEMO_TEACHER_PRICES`, `isDemoSlotAvailable`); supabase/functions/payment-callback/index.ts (books `teacher_id = 'sarah'`)
- Problem: Six prototype teachers ("sarah", "david", ...) have no account. The website and the app still show them in the marketplace next to real teachers, with invented ratings, review counts, lesson counts and reviews. create-payment charges the card at a fixed price (₺800 for "sarah") and payment-callback writes a confirmed booking. No teacher exists to be told about it, to get an email, or to join the class. The real reviews are then mixed into the invented 4.9 average (`armusEnrichDemoTeacherReviews`).
- Scenario: A visitor picks "Sarah M." (4.9 stars, 127 reviews) and pays ₺800 through iyzico. Nobody joins the Jitsi room. The student has to file a no-show report and wait for an admin to give the money back as a credit, not to the card. Showing invented reviews and lesson counts as genuine also breaks consumer-protection rules.
- Fix: Remove `TEACHERS` from the marketplace (teachers.html:1286, marketplace.js:231/243-244, mobile/lib/teachers.ts:231/248). Make create-payment and reschedule-booking refuse demo ids (`if (isDemoTeacher) return jsonResponse({ error: "Öğretmen bulunamadı." }, 400)`). Check `bookings where teacher_id in ('sarah','david','emily','michael','anna','james')` for paid lessons that need refunds.

### LOGIC-4: No minimum notice before a lesson, and a no-show report hides the teacher at once, so a teacher can be set up to fail
- Severity / confidence: medium / high
- Where: supabase/functions/create-payment/index.ts:577 (only `lessonStart < new Date()`); bookings.js:582-584 (`armusSlotHasStarted`) and booking.html:1385; supabase/functions/reschedule-booking/index.ts (a student's instant move accepts any future slot in the availability grid); supabase/migration_112.sql:264-285 (`handle_new_attendance_report` sets `hidden_from_new_students = true` when the report is inserted); supabase/migration_140.sql:26-44 (no-show can be reported `duration/5` minutes after the start)
- Problem: A slot can be booked, or a lesson moved to a slot, that starts within a minute. A no-show report 5 to 10 minutes later hides the teacher from new students before anyone checks it. If an admin upholds it, the lesson is refunded and the teacher is penalised (trial ladder: hidden 7, 14, 30 or 730 days; 10 upheld reports mean a ban).
- Scenario: A rival (or a student who wants a free lesson) books a 25-minute trial with teacher X at 14:00 when it is 13:59. The teacher's grid says "open", but they are not at the screen and the email or push arrives a minute before the start. At 14:05 the student files `no_show`, and X disappears from search. The admin sees "teacher never joined" (presence data) and upholds: the student gets the credit back and X goes up one level on the trial ladder. With a few accounts this reaches the 30-day or 730-day hide.
- Fix: Enforce a minimum notice (for example 2 to 12 hours, or a new `profiles.min_notice_hours` setting per teacher) in create-payment, payment-callback (credit instead of booking, like `time_passed`), reschedule-booking, and in the database:
  ```sql
  create or replace function public.enforce_min_booking_notice() returns trigger language plpgsql as $$
  begin
    if new.status = 'confirmed'
       and (tg_op = 'INSERT' or (new.lesson_date, new.lesson_time) is distinct from (old.lesson_date, old.lesson_time))
       and ((new.lesson_date + new.lesson_time::time) at time zone new.teacher_timezone) < now() + interval '2 hours' then
      raise exception using errcode = 'AR009', message = 'too_soon: ders en az 2 saat önceden alınmalı';
    end if;
    return new;
  end $$;
  create trigger bookings_enforce_min_notice before insert or update of lesson_date, lesson_time on bookings
    for each row execute procedure public.enforce_min_booking_notice();
  ```
  Also, in `handle_new_attendance_report`, skip the instant hide when the booking was created or moved less than the notice period before its start, or when `lesson_presence` shows the teacher joined.

### LOGIC-5: Lesson presence is reported by the user's own device, so a teacher can fake attendance and get a real no-show report marked false, leading to the student's ban
- Severity / confidence: medium / high
- Where: supabase/migration_112.sql:174-219 (`lesson_heartbeat`, granted to authenticated); class.html:726-736 (calls only on Jitsi `videoConferenceJoined`, but the RPC is open to the participant at any time); admin.html:4942-4955 (presence shown as the evidence); supabase/migration_140.sql:80-90 (3rd `false_report` means `is_banned = true`, and the ban trigger then forfeits the student's lessons and credits)
- Problem: `lesson_heartbeat` only checks that the caller is the booking's teacher or student and that the time is inside the window. It cannot tell whether that person was in the video call. The admin's only evidence for a "teacher never came" report is this table.
- Scenario: A teacher skips the lesson but runs `supabase.rpc('lesson_heartbeat', {p_booking_id})` every 60 seconds from a script (or leaves class.html open with Jitsi failing). The admin sees "Öğretmen: 14:00 (zamanında) girdi · ~50 dk kaldı" and dismisses the student's genuine report as false. After three of these, the student's account is closed and their credits forfeited. A student who wants to fake absence only has to not call it, which matters less because the rule looks at the teacher.
- Fix: Get presence from the call itself. Use moderated Jitsi rooms (JaaS/8x8 or self-hosted with JWT) and record `participant joined/left` webhooks server-side into `lesson_presence`, then `revoke execute on function public.lesson_heartbeat(uuid) from authenticated`. Until then, label the data in admin.html as "self-reported, page open", and do not allow `false_report` when presence is the only evidence (require a teacher explanation plus a recording or chat activity).

### LOGIC-6: Teachers can write `blocked_at` themselves, which escapes the monthly cancellation cap and can trap a student's credits
- Severity / confidence: medium / high
- Where: supabase/migration_96.sql:32-36 (`blocked_students_write_own ... for all`: insert and update with any `blocked_at`); supabase/migration_112.sql:579-609 (`count_block_cancellations_on_unblock`: `if old.blocked_at < now() - interval '30 days' then return old`); supabase/functions/cancel-booking/index.ts:274-283 (a cancellation does not count while a block exists); supabase/migration_112.sql:1211-1228 (`stuck_since = greatest(c.created_at, coalesce(bs.blocked_at, ...))`)
- Problem: The 3-per-month cap (with late cancellations counting double) is supposed to come back into force when a teacher unblocks within 30 days. That check reads a column the teacher controls. The same column also decides when a blocked student's stranded credits can be refunded to the card.
- Scenario: (a) A teacher who wants to drop five lessons this week inserts `blocked_students(student_id=S, blocked_at='2020-01-01')`, cancels S's lessons through cancel-booking (none count, including last-minute ones), then deletes the block. The trigger sees an old `blocked_at` and recounts nothing. This works for every student, with no limit. (b) A teacher blocks S with `blocked_at='2099-01-01'`. S's refunded and payment-issue credits with that teacher show `refundable_from` 2099-01-31 and can never be refunded to the card.
- Fix:
  ```sql
  drop policy if exists "blocked_students_write_own" on blocked_students;
  create policy "blocked_students_insert_own" on blocked_students for insert with check (auth.uid() = teacher_id);
  create policy "blocked_students_delete_own" on blocked_students for delete using (auth.uid() = teacher_id);
  create or replace function public.blocked_students_stamp() returns trigger language plpgsql as $$
  begin new.blocked_at := now(); return new; end $$;
  create trigger blocked_students_stamp before insert on blocked_students
    for each row execute procedure public.blocked_students_stamp();
  ```
  Neither client ever updates the row (teacher-blocks.js and mobile/lib/blocks.ts only insert and delete).

### LOGIC-7: Helper functions without a REVOKE can be called through RPC and reveal who booked or blocked whom; the referral code turns a shared link into an account id
- Severity / confidence: medium / high
- Where: supabase/migration_90.sql:59-78 (`teacher_may_contact_student`); supabase/migration_101.sql:35-46 (`is_pair_blocked`, whose own comment says it is "never exposed as its own RPC"); supabase/migration_124.sql:243-256 (`resolve_referral_code` returns the profile uuid to anon). There is no `revoke` for the first two, and Supabase grants EXECUTE on new public functions to anon and authenticated by default (the project revokes it elsewhere for this reason, for example migration_110.sql:129).
- Problem: `teacher_may_contact_student(student, teacher)` is SECURITY DEFINER and returns true exactly when a booking of any status exists between the two. `is_pair_blocked(teacher, student)` returns whether a block exists. Either can be called with any pair of ids.
- Scenario: (a) A teacher knows the ids of their own students (from bookings). For each of them they call `/rpc/teacher_may_contact_student` against every approved teacher id (public in masked_profiles) and see which rival teachers each student also books. (b) Someone posts their ARMUS invite link publicly. Anyone calls `resolve_referral_code` to get the full uuid, then the same probe shows the person's tutoring history, for example a YDS prep teacher. `is_pair_blocked` likewise shows which teachers blocked them.
- Fix: These functions are used inside RLS policies as the querying user, so revoking EXECUTE would break the policies. Instead, make them answer only for the caller:
  ```sql
  create or replace function public.is_pair_blocked(p_teacher_id uuid, p_student_id uuid)
  returns boolean language sql security definer stable set search_path = public as $$
    select (auth.uid() in (p_teacher_id, p_student_id) or public.is_admin())
       and exists (select 1 from blocked_students bs where bs.teacher_id = p_teacher_id and bs.student_id = p_student_id);
  $$;
  create or replace function public.teacher_may_contact_student(target_student_id uuid, acting_teacher_id uuid)
  returns boolean language sql security definer stable set search_path = public as $$
    select (acting_teacher_id = auth.uid() or public.is_admin())
      and exists (select 1 from profiles p where p.id = target_student_id and p.role = 'student')
      and (public.is_admin() or exists (select 1 from bookings b
            where b.student_id = target_student_id and b.teacher_id = acting_teacher_id::text));
  $$;
  ```
  Every current use (conversations, messages and message_reactions policies) already passes `auth.uid()` as one of the two ids. For referrals, return an opaque value instead of the uuid: have `register.html` call a new `claim_referral(code)` SECURITY DEFINER RPC that inserts the referrals row itself, and drop `resolve_referral_code` from anon.

### LOGIC-8: The overlap trigger takes no lock, so two bookings for overlapping (not identical) slots can both succeed
- Severity / confidence: low / high
- Where: supabase/migration_137.sql:33-63 (`enforce_no_overlapping_bookings`); supabase/migration_107.sql:71-74 (also runs on reschedule updates). Compare migration_110.sql:142-144, which does lock for the one-trial rule.
- Problem: The trigger runs `EXISTS(...)` under READ COMMITTED with no lock. Two transactions inserting or moving 10:00 and 10:30 for the same teacher do not see each other's uncommitted row, so both commit. The unique index only catches the exact same (date, time).
- Scenario: Two students' iyzico callbacks (or a credit-covered booking racing with a reschedule-booking move) land within milliseconds for 10:00 and 10:30. The teacher ends up with overlapping lessons, misses one, and the resulting no-show report counts against them.
- Fix: At the top of the trigger, after the `cancelled` check, serialise per teacher:
  ```sql
  perform pg_advisory_xact_lock(hashtextextended('armus-teacher-slots:' || new.teacher_id, 0));
  ```
  The plpgsql statement after it takes a fresh snapshot, so the second transaction sees the first one's committed row. The longer-term option is a stored `starts_at timestamptz` column with a btree_gist exclusion constraint on `tstzrange(starts_at, starts_at + duration)`.

### LOGIC-9: The first-lesson survey totals give away each student's answers to the teacher
- Severity / confidence: low / high
- Where: supabase/migration_134.sql:86-111 (`teacher_first_lesson_feedback`, granted to anon; `having count(*) >= 3`)
- Problem: The totals change by exactly one response each time a student answers, and they are readable at any time. The migration's own promise ("one student's own answers can't be picked out") does not hold once a teacher compares totals over time.
- Scenario: A teacher with 5 responses notes the totals, teaches a new student's first lesson, and checks again after the student answers. The difference is that student's six yes/no answers, for example "did not explain clearly". The student may then be treated differently.
- Fix: Publish snapshots instead of live counts. Keep a `first_lesson_feedback_published` table that a daily job refreshes only when at least 3 new responses have arrived since the last snapshot, have the RPC read that table, and raise the minimum to 5 or more.

### LOGIC-10: masked_reviews shows anyone, signed out included, each reviewer's exact last-lesson time, lesson count, level-test goal and country
- Severity / confidence: low / high
- Where: supabase/migration_136.sql:41-67 (`student_country`, `student_lessons`, `student_last_lesson_at = max(start time)`, `student_goal`), granted to anon
- Problem: The app only needs "10+ lessons" and "active in the last 30 days", but the view returns the exact timestamp of the reviewer's latest lesson and their exact count, next to their short name, country and exam goal.
- Scenario: Anyone can see that "Elif A. (TR, goal: yds)" had her last lesson with teacher X at 2026-12-05 18:00 and has 23 lessons. Together with get-teacher-busy-times this shows when she studies.
- Fix: Return the exact value only to the review's own participants and admins, and add booleans at the end of the view:
  ```sql
  -- in masked_reviews:
  case when auth.uid() = r.student_id or auth.uid()::text = r.teacher_id or public.is_admin()
       then lessons.last_at end as student_last_lesson_at,
  ...,
  (lessons.n >= 10) as student_long_term,
  (lessons.last_at > now() - interval '30 days') as student_recently_active
  ```
  Then switch mobile/lib/teachers.ts to the booleans.

### LOGIC-11: Level test: one client can stop results being saved for everyone, and a result attaches to whoever signs in next on that browser
- Severity / confidence: low / high
- Where: supabase/migration_114.sql:50 (global `count(*) ... > now() - interval '1 minute') >= 60`); supabase/migration_114.sql:67-90 (`claim_level_test`, 7-day window); seviye-testi.html:1164; auth.js:207-224 (claims on any sign-in)
- Problem: (a) The flood guard is one counter shared by all users, so a script calling `submit_level_test` 60 times a minute (anon is allowed) means nobody's result is saved and the admin's level-test numbers fill with fake rows. Scores and levels are chosen by the client, which is a documented trade-off and only affects the caller's own row. (b) The claim id and token stay in localStorage for 7 days, and `armusClaimPendingLevelTest` runs on every sign-in, not only on the account made right after the test.
- Scenario: (a) A script fires 60 calls a minute, and every real test-taker sees their result saved nowhere. (b) On a shared school or library PC, person A takes the test signed out. Days later person B signs in on that browser, and A's level and goal are attached to B's account and shown as B's `student_goal` on B's reviews.
- Fix: (a) Limit per IP using the existing `armus_request_ip()` (migration_115), for example 10 an hour, instead of the global 60 a minute. (b) Shorten the window (`created_at > now() - interval '2 hours'`), and claim only after a sign-up or sign-in that started from the result page (pass a flag). Clear `armusPendingLevelTest` on sign-out.

### LOGIC-12: The calendar feed can drop lessons for long-standing teachers and shows 25-minute trials as 50 minutes
- Severity / confidence: low / high
- Where: supabase/functions/calendar-feed/index.ts:107-111 (`select("*") ... neq("status","cancelled")` with no date filter, order or limit); :21 and :117 (`ARMUS_LESSON_MINUTES = 50`)
- Problem: PostgREST returns at most its max-rows setting (1000 by default) in no fixed order. get-teacher-busy-times documents this exact problem and works around it. A teacher with more than 1000 lessons gets an arbitrary 1000, so upcoming lessons can be missing from their Google or Apple calendar. Short trials also show with the wrong end time.
- Scenario: A teacher with 1,200 lessons in their history does not see tomorrow's booking in their phone calendar and misses it, then gets a no-show report.
- Fix: `.gte("lesson_date", <today minus 60 days>).order("lesson_date").order("lesson_time").limit(3000)`, and `const end = new Date(start.getTime() + (b.duration_minutes || 50) * 60000)`.

### LOGIC-13: A teacher can look "online now" forever
- Severity / confidence: low / high
- Where: auth.js:261-267 and mobile/app/(tabs)/_layout.tsx:93 write `profiles.last_active_at`; supabase/migration_104.sql (`enforce_teacher_profile_lock`) does not lock or limit it; masked_profiles passes it to anon
- Problem: The column takes any value the client sends.
- Scenario: `update profiles set last_active_at = '2099-01-01'` makes the teacher show as online on every card and profile indefinitely, an advantage in the marketplace.
- Fix: Add a BEFORE UPDATE trigger on profiles: `if new.last_active_at is distinct from old.last_active_at and not public.is_admin() then new.last_active_at := least(new.last_active_at, now()); end if;` (or replace the write with a `touch_presence()` RPC that sets `now()`).

### LOGIC-14: Reminder and DST emails go out again to people who already got them, and a moved lesson never gets a DST notice
- Severity / confidence: low / high
- Where: supabase/functions/send-lesson-reminder/index.ts:221, 240, 249 (any one failed send resets `reminder_sent` for both sides); supabase/functions/policy-notices/index.ts:253-254 (`if (!ok) continue` sends both emails again the next day); supabase/migration_107.sql:133 (`apply_booking_reschedule` resets `reminder_sent` but not `dst_notice_sent`)
- Problem: The "sent" flag covers both people, so a partial failure re-sends to the one who already got it. A DST notice can repeat once a day for up to 7 days while the other address keeps failing (for example a hard-bounced teacher email). A lesson moved after its notice went out keeps `dst_notice_sent = true`.
- Scenario: The teacher's email bounces at Resend, and the student gets "Saat değişikliği" every morning for a week. Or a student moves a lesson into the week the clocks change and gets no warning.
- Fix: Keep separate flags per recipient (`reminder_sent_student`, `reminder_sent_teacher`, and the same for DST) and retry only the side that failed. In `apply_booking_reschedule`, also set `dst_notice_sent = false`.

### LOGIC-15: For technical reports, the refund depends on numbers the student typed, and the admin prompt uses the wrong threshold for 25-minute trials
- Severity / confidence: low / high
- Where: supabase/migration_140.sql:251-262 (the refund depends on the report's `tech_side`/`minutes_held`); attendance.js:46-49 (set by the student); admin.html:4887 (`(report.minutesHeld ?? 0) < 25`)
- Problem: The admin can only uphold or dismiss. There is no field to correct the student's `tech_side = 'teacher'` / `minutes_held = 0`, so upholding "there was a technical problem" refunds automatically. admin.html still uses 25 for every lesson. For a 25-minute trial with 15 minutes held, it warns "this lesson will be refunded" but the database does not refund it (15*2 >= 25), so the admin decides on a false premise.
- Scenario: A student whose own Wi-Fi failed reports "teacher's side, 0 minutes held". The admin agrees a technical problem happened and clicks "Doğrula". The lesson is refunded and taken out of the teacher's pay.
- Fix: In admin.html, use `armusAttendanceLimits(booking).techRefundBelow` for the prompt. Add editable "side" and "minutes held" fields to the admin card, saved before the status change (`enforce_attendance_report_update` already lets an admin write them while the report is open). Show the teacher's explanation and presence next to them.

### LOGIC-16: Freely editable names undermine migration_83's identity rule, and approved teachers can rename without approval
- Severity / confidence: low / high
- Where: supabase/migration_83.sql:26 (`student_name = (select p.name from profiles ...)`); settings.html:975-994 and mobile/app/profile/edit.tsx (any user can update `name`); supabase/migration_104.sql (`name` is not among the locked fields for approved teachers)
- Problem: The review name is pinned to `profiles.name`, but the student can change that name just before posting. Approved teachers, whose identity was checked at application, can also rename themselves at any time without admin approval.
- Scenario: A student renames to a well-known person or to "ARMUS Destek", posts a review (the teacher sees the full name), then renames back. An approved teacher renames to another popular teacher's name so their short name ("Sarah M.") looks the same in search.
- Fix: Add `name` to the approved-teacher lock (route it through `pending_changes`). For students, rate-limit name changes (for example `profiles.name_changed_at`, at most one a month) and refuse names containing "ARMUS", "admin" or "destek".

### LOGIC-17: The login throttle can be reset by anyone
- Severity / confidence: low / high (may overlap with the auth audit)
- Where: supabase/migration_99.sql:42-91 (`reserve_login_attempt` and `resolve_login_attempt`, SECURITY DEFINER, no REVOKE)
- Problem: Both functions are meant only for login-with-throttle (service role), but anon can call them. `reserve_login_attempt(email)` returns an id, and `resolve_login_attempt(id, true)` then deletes every failed attempt for that email.
- Scenario: After 5 wrong passwords through login-with-throttle, an attacker calls the two RPCs, which clears the counter, and keeps guessing past the 6-per-15-minutes limit. Separately, Supabase Auth's `/auth/v1/token` endpoint can be called directly with the public anon key, which skips the throttle entirely.
- Fix: `revoke all on function public.reserve_login_attempt(text) from public, anon, authenticated; revoke all on function public.resolve_login_attempt(uuid, boolean) from public, anon, authenticated;` Also turn on Supabase Auth's own rate limits and CAPTCHA for password sign-in.

### LOGIC-18: A withdrawal request can be created with admin-only fields filled in
- Severity / confidence: low / high
- Where: supabase/migration_93.sql (`withdrawal_requests_insert_own` checks only `status = 'pending'`)
- Problem: On insert, a teacher can set `admin_note`, `processed_at` and `processed_by` (any admin's id).
- Scenario: A teacher files a request with `admin_note = 'Onaylandı – öncelikli ödeme'` and `processed_by = <admin id>`. A busy admin reads it as already checked by a colleague and pays without checking.
- Fix: Add `and admin_note is null and processed_at is null and processed_by is null` to the insert `with check`.

## Checks with nothing found
- Teacher profiles: `profiles` select is own or admin only (migration_67). masked_profiles leaves out email, phone, city, application details, ID and earnings; the teacher's name is shortened; country is only shown for teachers (migration_133).
- A student's profile row is visible only to a teacher they share a conversation with. Conversations started by a teacher need a booking (migration_90/101). Students' `last_active_at` is never written (site and app write it only for teachers).
- Withdrawal requests, IBANs and earnings are readable only by the teacher themselves or an admin. Earnings are calculated on the teacher's own page.
- get-teacher-busy-times returns only date and time: no student, price or id.
- calendar-feed is protected by a per-teacher uuid token that only that teacher can read and reset. No token leaks through views.
- masked_reviews no longer exposes student_id or booking_id to non-participants (migration_124). Student names are shortened for others.
- `first_lesson_feedback` rows: only the student and admins can read them. Insert requires the lesson to have started within 30 days, not be cancelled, have no open or upheld no-show, and be the first lesson with that teacher. One per student-teacher pair, and answers can't be edited. Abuse beyond LOGIC-9: none found.
- `claim_level_test`: needs both the random row id and a separate random uuid token (about 244 bits), so brute force is not practical. One claim only (`user_id is null`), signed-in users only, 7-day limit enforced on the server. `level_test_results` select is own or admin. Client-chosen scores are a documented trade-off and only affect the caller's own row.
- Reviews: `booking_id` unique (one per booking). Cancelled bookings and other people's bookings are refused (migration_44/61/83). No update or delete policy. `teacher_review_stats` and `teacher_marketplace_stats` return counts only.
- Attendance: one report per booking (`booking_id` unique). Insert must be 'open' with `false_report = false`, on the student's own confirmed booking with the matching teacher, from start + duration/5 (no_show) to end + 24 h (migration_140 thresholds checked: 50/5 = 10, 25/5 = 5; technical `minutes_held*2 < duration` gives under 25 and under 13). A teacher can explain only once and cannot change any other field. A decided report cannot be flipped (migration_122). The false-report count is correct and includes the current report. Only no_show reports hide the teacher.
- Booking checks in create-payment: self-booking refused (:410); real teachers must be approved, priced, not banned and not hidden_until; hidden_from_new_students allows only students with an earlier booking; the teacher's block is checked before charging; the slot must be in the teacher's grid (:569) and not in the past (:577). payment-callback checks again for a passed time, and the DB triggers check banned, blocked, locked student, one trial and overlap.
- Exact-slot double booking: blocked by the partial unique index (teacher, date, time) where not cancelled. Reschedule into a taken slot: the overlap trigger also runs on `update of lesson_date, lesson_time` (migration_107). Only the race in LOGIC-8 remains.
- Reschedule: only participants. A student's instant move needs 12 or more hours' notice and an open slot. Move and proposal limits are enforced by `enforce_reschedule_limits`, and apply_booking_reschedule locks the row and refuses past or started lessons.
- Time zones: lesson times are stored as wall-clock time in the teacher's zone at booking, and every window is computed in the DB with `at time zone teacher_timezone`. HEAD's single-pass JS `zonedTimeToUtc` was an hour off near a DST change. The uncommitted working-tree edit fixes all copies (bookings.js and nine edge functions), and the result now matches Postgres for both existing and skipped times. Not reported as a finding.
- Teacher monthly cancellation cap: weighted sum under an advisory lock, correct apart from the block bypass in LOGIC-6.
- Hidden or banned teachers: the marketplace filter matches create-payment. Messaging needs an approved teacher who isn't banned. A teacher can only clear their own hide through `self_unhide_from_new_students`, which is ladder-gated and checks auth.uid().
- Lesson reminder and review reminder: claimed atomically (`update ... where reminder_sent = false and status = 'confirmed'`), so overlapping cron runs don't send twice. A reschedule resets `reminder_sent`. Only the partial-failure case in LOGIC-14 remains.
- Earnings maths (mobile/lib/earnings.ts, bookings.js): only past bookings that aren't cancelled, plus regular lessons cancelled late. Trials count only the earliest converted one. Released after 7 days and not while `payout_hold` is set. Pending and paid withdrawals are subtracted. The amount isn't checked on the server, which migration_93 documents as an admin check.
- Referrals: self-referral refused by a CHECK, one referral per referred account (unique), and copied codes resolve to the real owner (migration_124). Only the reward timing issue in LOGIC-2 remains.
