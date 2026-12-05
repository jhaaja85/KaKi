# Climbing competition site

Static site (HTML/CSS/JS, no build step) on GitHub Pages, backed by Supabase (Postgres, Auth, RLS, Realtime).
Full design: [PLAN.md](PLAN.md).

| File | Purpose |
|---|---|
| `schema.sql` | Tables, grades seed, views, triggers, RLS. Run unchanged in test **and** live projects |
| `reset.sql` | Clears ticks and routes, sets status back to `setup` (keeps profiles/admin) |
| `index.html`, `style.css`, `app.js` | The site |
| `config.js` | **Live** Supabase URL + anon key (`ENV: "live"`) |
| `config.test.js` | **Test** project config (`ENV: "test"` shows a red TEST banner) |

## Supabase setup (do this for the test project first, then live)

1. Create a project at supabase.com.
2. **Authentication → Providers → Email**: turn **off** "Confirm email".
3. **SQL editor**: paste and run `schema.sql`.
4. **Project settings → API**: copy the Project URL and the `anon` public key into `config.test.js` (test) or `config.js` (live).
5. Register your own account on the site, then make it admin in the SQL editor:
   ```sql
   update public.profiles set is_admin = true
   where id = (select id from auth.users where email = 'you@example.com');
   ```

## Upgrading an existing project

Projects created before a schema change need the matching file from `migrations/` run once in the SQL editor
(`001_setter_solo_mode.sql` for the setter-points toggle, `002_password_reset.sql` for password reset, `003_delete_hidden_routes.sql` for deleting hidden routes, `004_scores_visibility.sql` for the show/hide scores setting, `005_unknown_setter_claim.sql` for unknown-setter routes). Fresh projects get everything from `schema.sql`.

## Run locally against the test project

```bash
cp config.test.js config.js   # don't commit this change to config.js
python3 -m http.server 8000   # open http://localhost:8000
```

Restore the live `config.js` (`git checkout config.js`) before deploying.

## Deploy to GitHub Pages

Push to GitHub, then **Settings → Pages → Deploy from branch → `main` / root**.
Add the Pages URL under Supabase **Authentication → URL Configuration**.

## Go-live checklist

1. Create the live project and run `schema.sql`.
2. Register your account on the live site, set `is_admin = true` for it.
3. Confirm status is `setup`.
4. `config.js` has the live URL/key and `ENV: "live"`.
5. Add the Pages URL to the live project's Auth redirect URLs.
6. Smoke test on a real phone: register, add a route, start, tick, hide/restore. Then run `reset.sql`.
7. Open the live project the day before the event (free projects pause after ~1 week idle).

## Scoring (enforced in the database views)

Each route is worth 100 points split between everyone who ticked it (100 / climbers). If the setter is the
only climber of their own route they get 0, 50 (default) or 100 points, as chosen by the admin with the
"setter's points" toggle (`competition.setter_solo_mode`). The admin can permanently delete a hidden route (and its ticks) to free its number. Hidden routes contribute nothing; restoring brings everything
back unchanged. Suggested grades never affect points; the site shows the median per route.

## Showing or hiding live scores

The admin card (under the leaderboard) has a **Live scores for players: Visible / Hidden** switch. While hidden,
players see no leaderboard, points, climber counts or other people's ticks (they still see their own ticks), and
the export is admin-only. This is enforced in the database, not only on the page; the admin always sees everything.
Switch it back to Visible to reveal the standings.

## Unknown setters and claiming

When adding a route the admin can tick **Setter unknown**. The route shows "Unknown" in the Setter column and any
logged-in player can tap **I set this** to claim it (first claim wins; not possible once the competition is finished).
An unclaimed route has no setter, so a solo climber of it earns the full 100 points. The admin can reset a claimed
route to unknown with the **Unknown setter** button, e.g. after a mistaken claim.

## Details and export

Tap a route number to see who ticked it (with their suggested grade and thumbs-up), or a climber's name (also the
setter's) to see their ticks and points. **Export results matrix (CSV)** downloads one row per climber and one
column per visible route (1 = ticked), plus rank, points, tick counts and points per route. The file uses `;` as
separator and `,` as decimal mark (Finnish Excel); for English-locale Excel change `CSV_SEP`/`CSV_DECIMAL` in `app.js`.
Google Sheets detects the separator itself.

## Forgotten passwords (no email needed)

On the login sheet, **Forgot password?** lets anyone set a new password for an email address, with no email and no
admin. This is deliberately lightweight, so anyone who knows another climber's email could change their password.
To add a guard, set a club code (announce it at the venue); the reset form then requires it:

```sql
insert into public.app_secrets values ('reset_code', 'my-club-code')
  on conflict (key) do update set value = excluded.value;
-- to turn the guard off again:
delete from public.app_secrets where key = 'reset_code';
```

## Optional hardening

Open registration lets anyone with the URL sign up. To require a join code, check it in the `handle_new_user`
trigger (compare `new.raw_user_meta_data ->> 'join_code'`, raise an exception on mismatch) and add a field to the
register form.
