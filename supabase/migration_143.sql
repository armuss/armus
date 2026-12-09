-- migration_143: sign-up with Apple or Google (the app's new buttons)
--
-- handle_new_user makes the profile for every new account. For an account
-- made through Google or Apple it now also
--   - marks the email as verified: the provider already checked it (the
--     claim is in the provider's own data, which the client can't write -
--     an email sign-up's metadata is ignored here), so these students
--     skip the 6-digit code
--   - takes the name from Google's "full_name" when "name" is missing
--     (Apple sends no name in its token; the app saves it after sign-in)
--   - always makes a student
-- Email sign-ups work exactly as before.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  v_provider text := coalesce(new.raw_app_meta_data->>'provider', 'email');
  v_social boolean := v_provider in ('google', 'apple');
begin
  insert into public.profiles (id, email, name, role, city, referral_code, email_verified)
  values (
    new.id,
    new.email,
    coalesce(nullif(new.raw_user_meta_data->>'name', ''), case when v_social then new.raw_user_meta_data->>'full_name' end, ''),
    case when v_social then 'student' else coalesce(new.raw_user_meta_data->>'role', 'student') end,
    case when v_social then null else new.raw_user_meta_data->>'city' end,
    upper(left(replace(new.id::text, '-', ''), 10)),
    v_social and new.email is not null and coalesce(new.raw_user_meta_data->>'email_verified', 'false') = 'true'
  );
  return new;
end;
$$;

-- check: should print the function's first line
select left(pg_get_functiondef('public.handle_new_user()'::regprocedure), 60) as handle_new_user;
