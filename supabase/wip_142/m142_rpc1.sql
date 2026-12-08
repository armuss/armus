create or replace function public.handle_new_attendance_report()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- migration_112.sql: only "the teacher never came" hides them while
  -- it's reviewed - a late start is a warning, a technical problem isn't
  -- misconduct
  if new.type <> 'no_show' then
    return new;
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  update profiles
  set hidden_from_new_students = true,
      hidden_reason = coalesce(penalty_hide_reason, new.type),
      hidden_at = now()
  where id::text = new.teacher_id
    and coalesce(is_banned, false) = false;

  -- migration_142.sql: the bypass ends with this one write - it lasts the
  -- whole transaction otherwise, and the client's next statement in it
  -- (a GraphQL request runs several) would skip the profile locks too
  perform set_config('armus.attendance_system_update', 'off', true);

  return new;
end;
$$;

create or replace function public.self_unhide_from_new_students(p_ack boolean default false)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  t record;
begin
  select * into t from profiles where id = auth.uid();
  if t is null then
    return 'no_action';
  end if;

  if t.penalty_hide_reason is distinct from 'trial_no_show' or t.trial_hidden_tier = 0 then
    return 'no_action';
  end if;

  if exists (
    select 1 from attendance_reports
    where teacher_id = auth.uid()::text and status in ('open', 'explained')
      and type = 'no_show'
  ) then
    return 'not_eligible';
  end if;

  if t.trial_unhide_eligible_at is null or now() < t.trial_unhide_eligible_at then
    return 'not_eligible';
  end if;

  if t.trial_unhide_requires_ack and not p_ack then
    return 'ack_required';
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  update profiles
  set hidden_from_new_students = false,
      hidden_reason = null,
      hidden_at = null,
      penalty_hide_reason = null,
      trial_hidden_tier = 0,
      trial_unhide_eligible_at = null,
      trial_unhide_requires_ack = false
  where id = auth.uid();

  -- migration_142.sql: the bypass ends with this write
  perform set_config('armus.attendance_system_update', 'off', true);

  return 'ok';
end;
$$;

create or replace function public.handle_attendance_report_resolution()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  total_no_shows integer;
  recent_no_shows integer;
  report_teacher_tz text;
  month_start_local timestamptz;
  month_end_local timestamptz;
  month_lesson_count integer;
  month_late_count integer;
  booking_type text;
  new_trial_count integer;
  new_tier integer;
  unhide_at timestamptz;
  requires_ack boolean;
  false_count integer;
begin
  if new.status is not distinct from old.status then
    return new;
  end if;

  -- migration_142.sql: only an admin's decision acts on profiles - the
  -- reported teacher's own "explained" update never turns the bypass on
  if new.status not in ('dismissed', 'upheld') then
    return new;
  end if;

  perform set_config('armus.attendance_system_update', 'on', true);

  if new.status = 'dismissed' then

    -- migration_112.sql: a made-up report - warn the student twice, close
    -- their account on the third
    if new.false_report then
      select count(*) into false_count
      from attendance_reports
      where student_id = new.student_id and false_report;

      if false_count >= 3 then
        update profiles set is_banned = true, banned_at = now()
        where id = new.student_id and coalesce(is_banned, false) = false;
      end if;

      perform public.notify_policy(jsonb_build_object('type', 'false_report', 'report_id', new.id, 'count', false_count));
    end if;

    -- another no-show report still waiting for review keeps the hide in
    -- place (only those hide - migration_112.sql)
    if exists (
      select 1 from attendance_reports
      where teacher_id = new.teacher_id and status in ('open', 'explained') and id <> new.id
        and type = 'no_show'
    ) then
      perform set_config('armus.attendance_system_update', 'off', true);
      return new;
    end if;

    -- migration_104.sql: nothing else pending - back to whatever penalty
    -- is actually in force (penalty_hide_reason), independent of this
    -- false alarm. This used to refuse to unhide anyone with an upheld
    -- report ANYWHERE in their history, including one long since served
    -- (a tier-1 trial hide is cleared the same day) or already lifted by
    -- an admin - so for any teacher with a past upheld report, a later
    -- false alarm, once dismissed, left them hidden from new students
    -- indefinitely. An active hidden_until (the hidden-from-everyone
    -- escalation) is its own column with its own expiry and is left
    -- alone; every path that sets it also sets a penalty, so the old
    -- "coalesce(hidden_until, now()) <= now()" guard here is no longer
    -- needed (and it's what stranded a teacher whose false alarm was
    -- dismissed DURING an escalation - nothing ever came back to unhide
    -- them after it expired).
    update profiles
    set hidden_from_new_students = (penalty_hide_reason is not null),
        hidden_reason = penalty_hide_reason,
        hidden_at = case when penalty_hide_reason is null then null else hidden_at end
    where id::text = new.teacher_id;
    perform set_config('armus.attendance_system_update', 'off', true);
    return new;
  end if;

  if new.status = 'upheld' then

    if new.type = 'no_show' then

      -- migration_106.sql: the lesson never happened - back to the
      -- student, out of the teacher's pay (it used to stay "confirmed"
      -- and count as a completed, paid lesson)
      if public.refund_teacher_no_show_lesson(new.booking_id) then
        perform public.notify_teacher_no_show_refunds(array[new.booking_id]);
      end if;

      select count(*) into total_no_shows
      from attendance_reports
      where teacher_id = new.teacher_id and type = 'no_show' and status = 'upheld';

      if total_no_shows >= 10 then
        update profiles set is_banned = true, banned_at = now() where id::text = new.teacher_id;
      else
        select count(*) into recent_no_shows
        from attendance_reports
        where teacher_id = new.teacher_id and type = 'no_show' and status = 'upheld'
          and created_at >= now() - interval '30 days';

        if recent_no_shows >= 3 then
          update profiles
          set hidden_until = greatest(coalesce(hidden_until, now()), now() + interval '14 days')
          where id::text = new.teacher_id;

          -- migration_112.sql: and the admin is told to consider a ban
          -- (once per 30 days)
          update profiles
          set ban_suggested_at = now()
          where id::text = new.teacher_id
            and coalesce(is_banned, false) = false
            and (ban_suggested_at is null or ban_suggested_at < now() - interval '30 days');
          if found then
            perform public.notify_policy(jsonb_build_object('type', 'ban_suggestion', 'teacher_id', new.teacher_id, 'count', recent_no_shows));
          end if;
        end if;
      end if;

      -- migration_100.sql: a SEPARATE, finer-grained ladder for a missed
      -- TRIAL specifically (a new student's first impression) - counts
      -- LIFETIME upheld trial no-shows and escalates per occurrence,
      -- independent of (and in addition to) the flat thresholds just
      -- above. Only ever hides from NEW students (hidden_from_new_students),
      -- never the harsher hidden-from-everyone tier, and is only ever
      -- cleared by the teacher's own action (self_unhide_from_new_students
      -- below) once eligible - never automatically.
      select b.type into booking_type from bookings b where b.id = new.booking_id;

      if booking_type = 'trial' then
        update profiles
        set trial_noshow_count = trial_noshow_count + 1
        where id::text = new.teacher_id
        returning trial_noshow_count into new_trial_count;

        if new_trial_count is not null then
          new_tier := least(new_trial_count, 5);

          unhide_at := case new_tier
            when 1 then now()
            when 2 then now() + interval '7 days'
            when 3 then now() + interval '14 days'
            when 4 then now() + interval '30 days'
            else now() + interval '730 days'
          end;
          requires_ack := new_tier <= 2;

          -- migration_104.sql: records the penalty, but never downgrades
          -- an admin-only regular penalty already in force into this
          -- self-service one
          update profiles
          set hidden_from_new_students = true,
              penalty_hide_reason = case when penalty_hide_reason in ('no_show', 'late') then penalty_hide_reason else 'trial_no_show' end,
              hidden_reason = case when penalty_hide_reason in ('no_show', 'late') then penalty_hide_reason else 'trial_no_show' end,
              hidden_at = now(),
              trial_hidden_tier = new_tier,
              trial_unhide_eligible_at = unhide_at,
              trial_unhide_requires_ack = requires_ack
          where id::text = new.teacher_id
            and coalesce(is_banned, false) = false;
        end if;
      else
        -- migration_104.sql: a regular (non-trial) upheld no-show keeps
        -- the teacher hidden from new students until an admin clears it
        -- - the existing behavior, now recorded as a penalty instead of
        -- only implied by the report having been pending
        update profiles
        set hidden_from_new_students = true,
            penalty_hide_reason = 'no_show',
            hidden_reason = 'no_show'
        where id::text = new.teacher_id;
      end if;

    elsif new.type = 'late' then

      -- migration_112.sql: a confirmed late start is a warning - no hide.
      -- Only a pattern (over 5% of a month's lessons) still hides the
      -- teacher from everyone for 30 days.
      select b.teacher_timezone into report_teacher_tz
      from bookings b where b.id = new.booking_id;
      report_teacher_tz := coalesce(report_teacher_tz, 'Europe/Istanbul');

      month_start_local := date_trunc('month', new.created_at at time zone report_teacher_tz) at time zone report_teacher_tz;
      month_end_local := month_start_local + interval '1 month';

      select count(*) into month_lesson_count
      from bookings b
      where b.teacher_id = new.teacher_id
        and b.status <> 'cancelled'
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) >= month_start_local
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) < month_end_local
        and ((b.lesson_date + b.lesson_time::time) at time zone b.teacher_timezone) <= now();

      select count(*) into month_late_count
      from attendance_reports
      where teacher_id = new.teacher_id and type = 'late' and status = 'upheld'
        and created_at >= month_start_local and created_at < month_end_local;

      if month_lesson_count > 0 and (month_late_count::numeric / month_lesson_count) > 0.05 then
        update profiles
        set hidden_until = greatest(coalesce(hidden_until, now()), now() + interval '30 days')
        where id::text = new.teacher_id;
      end if;

    elsif new.type = 'technical' then

      -- migration_112.sql: the teacher's side, under half the lesson held -
      -- the lesson goes back to the student, no penalty. migration_140.sql:
      -- half of the lesson's own length (under 25 of 50 minutes, under 13
      -- of a 25-minute trial)
      if new.tech_side = 'teacher'
         and coalesce(new.minutes_held, 0) * 2 < coalesce((select b.duration_minutes from bookings b where b.id = new.booking_id), 50) then
        if public.refund_technical_issue_lesson(new.booking_id) then
          perform public.notify_policy(jsonb_build_object('type', 'technical_refund', 'booking_id', new.booking_id));
        end if;
      end if;

    end if;

  end if;

  perform set_config('armus.attendance_system_update', 'off', true);

  return new;
end;
$$;
