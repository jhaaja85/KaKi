-- Adds password reset without email. Run once on a project that already ran the earlier schema.
-- (Fresh projects get this from schema.sql; do not run it there.)

-- ───────────────────────── Password reset without email ─────────────────────────
-- Anyone who knows an account's email can set a new password from the site.
-- Optional guard: if a row ('reset_code', '<secret>') exists in app_secrets, the caller must also give that club code.
--   set:    insert into public.app_secrets values ('reset_code', 'my-club-code')
--             on conflict (key) do update set value = excluded.value;
--   remove: delete from public.app_secrets where key = 'reset_code';

create table public.app_secrets (key text primary key, value text not null);
alter table public.app_secrets enable row level security;   -- no policies: unreadable from the API
revoke all on public.app_secrets from anon, authenticated;

create function public.reset_password(p_email text, p_new_password text, p_code text default null)
returns void language plpgsql security definer set search_path = public, extensions, auth as $$
declare
  v_code text;
  v_id uuid;
begin
  select value into v_code from public.app_secrets where key = 'reset_code';
  if v_code is not null and p_code is distinct from v_code then
    raise exception 'Wrong or missing club code';
  end if;
  if char_length(coalesce(p_new_password, '')) < 6 then
    raise exception 'Password must be at least 6 characters';
  end if;
  select id into v_id from auth.users where lower(email) = lower(btrim(p_email));
  if v_id is null then
    raise exception 'No account with that email';
  end if;
  update auth.users
     set encrypted_password = extensions.crypt(p_new_password, extensions.gen_salt('bf')),
         updated_at = now()
   where id = v_id;
end;
$$;
revoke all on function public.reset_password(text, text, text) from public;
grant execute on function public.reset_password(text, text, text) to anon, authenticated;
