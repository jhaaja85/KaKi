-- Routes with an unknown setter (setter_id NULL) that logged-in players can claim.
-- Run once on a project that already ran the earlier schema. Fresh projects get this from schema.sql.

alter table public.routes alter column setter_id drop not null;

-- Same columns as before; only the join to profiles becomes a left join so unknown-setter routes still appear.
create or replace view public.route_stats_raw as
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


create policy routes_admin_insert on public.routes for insert to authenticated
  with check (public.is_admin() and not hidden and public.competition_status() <> 'finished');

grant update (setter_id) on public.routes to authenticated;   -- RLS: admin only (players claim via claim_route())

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

