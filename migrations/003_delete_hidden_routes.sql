-- Lets the admin permanently delete a HIDDEN route (frees its number; its ticks are deleted too).
-- Run once on a project that already ran the earlier schema. Fresh projects get this from schema.sql.

alter table public.ticks
  drop constraint ticks_route_id_fkey,
  add  constraint ticks_route_id_fkey foreign key (route_id) references public.routes (id) on delete cascade;

grant delete on public.routes to authenticated;

create policy routes_admin_delete on public.routes for delete to authenticated
  using (public.is_admin() and hidden);
