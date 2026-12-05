-- Adds the admin setting "show / hide live scores" and enforces it in the database.
-- Run once on a project that already ran the earlier schema. Fresh projects get this from schema.sql.
-- Safe to run before or after deploying the new site code.

alter table public.competition add column scores_visible boolean not null default true;
grant update (scores_visible) on public.competition to authenticated;   -- RLS: admin only

-- True when this caller may see scores: always for the admin, otherwise only while the admin has scores switched on.
create function public.can_see_scores() returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_admin() or coalesce((select scores_visible from public.competition where id = 1), true);
$$;

drop view public.leaderboard;
drop view public.route_stats;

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
join public.profiles p on p.id = r.setter_id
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

revoke all on public.route_stats, public.route_stats_raw, public.leaderboard from anon, authenticated;
grant select on public.route_stats, public.leaderboard to anon, authenticated;

drop policy ticks_read on public.ticks;
create policy ticks_read on public.ticks for select to anon, authenticated
  using (user_id = auth.uid() or public.can_see_scores());
