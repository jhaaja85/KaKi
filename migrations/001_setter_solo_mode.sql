-- Adds the admin-controlled "setter solo points" setting (none / half / full).
-- Run once in the SQL editor of a project that already ran the ORIGINAL schema.sql.
-- (Fresh projects get this from schema.sql; do not run it there.)

alter table public.competition
  add column setter_solo_mode text not null default 'half'
  check (setter_solo_mode in ('none', 'half', 'full'));

grant update (setter_solo_mode) on public.competition to authenticated;  -- RLS: admin only

create or replace view public.route_stats with (security_invoker = true) as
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
