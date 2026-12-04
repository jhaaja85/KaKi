-- Clears all ticks and routes and puts the competition back to 'setup'.
-- Profiles (and the admin flag) are kept. Run in the SQL editor.
-- Use it between test runs and after the live dress rehearsal.

truncate table public.ticks, public.routes restart identity;
update public.competition set status = 'setup' where id = 1;

-- Optional: also remove every non-admin account (uncomment).
-- delete from auth.users where id in (select id from public.profiles where not is_admin);
