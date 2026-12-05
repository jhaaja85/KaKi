-- Climbing competition: schema, RLS, triggers, views.
-- Run once in the Supabase SQL editor (same script for test and live projects).

-- ───────────────────────── Tables ─────────────────────────

create table public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 40),
  is_admin     boolean not null default false,
  created_at   timestamptz not null default now()
);

create type public.competition_status as enum ('setup', 'running', 'finished');

create table public.competition (
  id     int primary key default 1 check (id = 1),
  status public.competition_status not null default 'setup',
  -- Points a setter gets when they are the ONLY climber of their own route.
  setter_solo_mode text not null default 'half' check (setter_solo_mode in ('none', 'half', 'full')),
  -- When false, players cannot see scores (leaderboard, points, who ticked what); the admin always can.
  scores_visible boolean not null default true
);
insert into public.competition (id, status) values (1, 'setup');

create table public.grades (
  grade      text primary key,
  sort_order int not null unique
);
insert into public.grades (grade, sort_order)
select g, row_number() over ()
from unnest(array['3','4','4+','5','5+','6A','6A+','6B','6B+','6C','6C+',
                  '7A','7A+','7B','7B+','7C','7C+','8A','8A+','8B','8B+','8C']) as g;

create table public.routes (
  id              bigint generated always as identity primary key,
  number          int  not null unique check (number > 0),   -- unique across hidden routes too
  suggested_grade text not null references public.grades (grade),
  setter_id       uuid references public.profiles (id),      -- NULL = unknown setter (anyone can claim it)
  hidden          boolean not null default false,
  hidden_at       timestamptz,
  created_at      timestamptz not null default now()
);

create table public.ticks (
  id              bigint generated always as identity primary key,
  route_id        bigint not null references public.routes (id) on delete cascade,
  user_id         uuid   not null references public.profiles (id),
  suggested_grade text   not null references public.grades (grade),
  liked           boolean not null default false,
  created_at      timestamptz not null default now(),
  unique (route_id, user_id)
);
create index ticks_user_idx on public.ticks (user_id);

-- ───────────────────────── Helpers & triggers ─────────────────────────

create function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select p.is_admin from public.profiles p where p.id = auth.uid()), false);
$$;

create function public.competition_status() returns public.competition_status
language sql stable security definer set search_path = public as $$
  select status from public.competition where id = 1;
$$;

-- True when this caller may see scores: always for the admin, otherwise only while the admin has scores switched on.
create function public.can_see_scores() returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or coalesce((select scores_visible from public.competition where id = 1), true);
$$;

-- Auto-create a profile on signup.
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    left(coalesce(nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
                  split_part(new.email, '@', 1), 'Climber'), 40)
  );
  return new;
end;
$$;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Keep hidden_at in step with hidden.
create function public.routes_set_hidden_at() returns trigger
language plpgsql as $$
begin
  if new.hidden and not old.hidden then new.hidden_at := now();
  elsif not new.hidden then new.hidden_at := null;
  end if;
  return new;
end;
$$;
create trigger routes_hidden_at
  before update on public.routes
  for each row execute function public.routes_set_hidden_at();

-- ───────────────────────── Views (computed, never stored) ─────────────────────────

-- route_stats_raw: unmasked numbers, internal only (never granted to API roles). It runs with the view owner's
-- rights so it counts ALL ticks regardless of row-level security. Visible routes only.
create view public.route_stats_raw as
with agg as (
  select t.route_id,
         count(*)                                              as n,
         count(*) filter (where t.liked)                       as likes,
         min(t.user_id::text)                                  as only_user,
         percentile_disc(0.5) within group (order by g.sort_order) as median_sort
  from public.ticks t
  join public.grades g on g.grade = t.suggested_grade
  group by t.route_id
)
select r.id                              as route_id,
       r.number,
       r.suggested_grade,
       gm.grade                          as median_grade,
       r.setter_id,
       p.display_name                    as setter_name,
       coalesce(a.n, 0)::int             as tick_count,
       coalesce(a.likes, 0)::int         as likes,
       case
         when coalesce(a.n, 0) = 0 then 100.0
         when a.n = 1 and a.only_user = r.setter_id::text then
           case c.setter_solo_mode when 'none' then 0.0 when 'full' then 100.0 else 50.0 end
         else round(100.0 / a.n, 2)
       end::numeric(6, 2)                as points
from public.routes r
left join public.profiles p on p.id = r.setter_id
left join agg a on a.route_id = r.id
cross join public.competition c
left join public.grades gm on gm.sort_order = a.median_sort
where not r.hidden;

-- route_stats: what the site reads. Counts, likes, points and the median grade are NULL for players while the
-- admin has scores hidden. (Also a definer view on purpose: the masking happens here, not in client code.)
create view public.route_stats as
select raw.route_id, raw.number, raw.suggested_grade,
       case when s.v then raw.median_grade end as median_grade,
       raw.setter_id, raw.setter_name,
       case when s.v then raw.tick_count end   as tick_count,
       case when s.v then raw.likes end        as likes,
       case when s.v then raw.points end       as points
from public.route_stats_raw raw
cross join (select public.can_see_scores() as v) s;

-- Ticks on hidden routes drop out because route_stats_raw excludes them. Ties share a rank.
-- points / ticks / rank are NULL for players while scores are hidden.
create view public.leaderboard as
with totals as (
  select p.id as user_id, p.display_name,
         coalesce(sum(rs.points), 0)::numeric(10, 2) as points,
         count(rs.route_id)::int                     as ticks
  from public.profiles p
  left join public.ticks t             on t.user_id = p.id
  left join public.route_stats_raw rs  on rs.route_id = t.route_id
  group by p.id, p.display_name
)
select t.user_id, t.display_name,
       case when s.v then t.points end as points,
       case when s.v then t.ticks end  as ticks,
       case when s.v then rank() over (order by t.points desc)::int end as rank
from totals t
cross join (select public.can_see_scores() as v) s;

-- ───────────────────────── Privileges (least privilege) ─────────────────────────

revoke all on public.profiles, public.competition, public.grades,
              public.routes, public.ticks, public.route_stats, public.route_stats_raw, public.leaderboard
  from anon, authenticated;

grant select on public.profiles, public.competition, public.grades,
                public.routes, public.ticks, public.route_stats, public.leaderboard
  to anon, authenticated;

grant update (display_name)         on public.profiles    to authenticated;  -- never is_admin
grant update (status, setter_solo_mode, scores_visible) on public.competition to authenticated;  -- RLS: admin only
grant insert (number, suggested_grade, setter_id) on public.routes to authenticated;
grant update (hidden, setter_id)    on public.routes      to authenticated;  -- RLS: admin only (players claim via claim_route())
grant insert (route_id, user_id, suggested_grade, liked) on public.ticks to authenticated;
grant update (suggested_grade, liked) on public.ticks     to authenticated;
grant delete                        on public.ticks       to authenticated;
grant delete                        on public.routes      to authenticated;  -- RLS: admin, hidden routes only

-- ───────────────────────── Row-level security ─────────────────────────

alter table public.profiles    enable row level security;
alter table public.competition enable row level security;
alter table public.grades      enable row level security;
alter table public.routes      enable row level security;
alter table public.ticks       enable row level security;

create policy profiles_read   on public.profiles for select to anon, authenticated using (true);
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

create policy competition_read   on public.competition for select to anon, authenticated using (true);
create policy competition_update on public.competition for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

create policy grades_read on public.grades for select to anon, authenticated using (true);

create policy routes_read on public.routes for select to anon, authenticated
  using (not hidden or public.is_admin());
create policy routes_insert on public.routes for insert to authenticated
  with check (setter_id = auth.uid() and not hidden and public.competition_status() <> 'finished');
-- Admin may also add routes with an unknown (NULL) setter, or for anyone.
create policy routes_admin_insert on public.routes for insert to authenticated
  with check (public.is_admin() and not hidden and public.competition_status() <> 'finished');
create policy routes_admin_update on public.routes for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

create policy routes_admin_delete on public.routes for delete to authenticated
  using (public.is_admin() and hidden);   -- deleting also removes the route's ticks (cascade)

-- Players see everyone's ticks only while scores are visible; they always see their own.
create policy ticks_read on public.ticks for select to anon, authenticated
  using (user_id = auth.uid() or public.can_see_scores());
create policy ticks_insert on public.ticks for insert to authenticated
  with check (
    user_id = auth.uid()
    and public.competition_status() = 'running'
    and exists (select 1 from public.routes r where r.id = route_id and not r.hidden)
  );
create policy ticks_update on public.ticks for update to authenticated
  using (user_id = auth.uid() and public.competition_status() = 'running'
         and exists (select 1 from public.routes r where r.id = route_id and not r.hidden))
  with check (user_id = auth.uid());
create policy ticks_delete on public.ticks for delete to authenticated
  using (user_id = auth.uid() and public.competition_status() = 'running'
         and exists (select 1 from public.routes r where r.id = route_id and not r.hidden));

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

-- A logged-in player claims a route whose setter is unknown. First claim wins; nothing else about the route can change.
create function public.claim_route(p_route_id bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then
    raise exception 'Log in to claim a route';
  end if;
  if public.competition_status() = 'finished' then
    raise exception 'The competition has finished';
  end if;
  update public.routes set setter_id = auth.uid()
   where id = p_route_id and setter_id is null and not hidden;
  if not found then
    raise exception 'This route is not available to claim';
  end if;
end;
$$;
revoke all on function public.claim_route(bigint) from public;
grant execute on function public.claim_route(bigint) to authenticated;

-- ───────────────────────── Realtime ─────────────────────────

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.ticks, public.routes,
                                                   public.competition, public.profiles;
  end if;
end $$;

-- After registering your own account on the site, make it the admin:
--   update public.profiles set is_admin = true where id = (select id from auth.users where email = 'you@example.com');
