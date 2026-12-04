# Implementation plan: climbing competition site (Supabase + GitHub Pages)

## Functionality

- One admin account that can hide and restore routes
- Users can register themselves to the competition
- All registered users can add routes (route number and suggested grade)
- Once the admin starts the competition, registered users can tick routes as completed
- When ticking, the user gives a suggested grade and can optionally give a thumbs up
- Points per route: 100 divided by the number of people who climbed it. If the route setter is the only one who completed it, they get 50 points.
- UI: leaderboard on top, a separate table below for ticking routes

## Assumptions to confirm

1. **Setter ticking:** the setter may tick their own route. If the setter is the only ticker, they get 50 points. Otherwise every ticker, setter included, gets 100 / (number of tickers).
2. **Who can add routes:** any registered user can add a route and becomes its setter. Only the admin can hide or restore routes.
3. **Route creation phase:** routes can be added before and during the competition. Points are recomputed live.
4. **Suggested grade:** informational only, does not affect points. The site shows the median suggested grade per route.
5. **Login:** email and password through Supabase Auth, email confirmation off for simplicity (or magic link as an alternative).

## 1. Architecture

- **Frontend:** static HTML, JS and CSS, using `@supabase/supabase-js` from a CDN. No build step, deploys straight to GitHub Pages.
- **Backend:** Supabase Postgres, Auth, row-level security (RLS) and a realtime channel for live leaderboard updates.
- **Security:** the anon key is public, so RLS is the real protection. All rules (competition state, one tick per user per route, admin-only actions) are enforced in the database, not in the JS.

## 2. Data model

```
profiles       id (= auth.users.id), display_name, is_admin bool default false, created_at
competition    id (single row), status enum('setup','running','finished')
grades         grade text primary key, sort_order int      -- Fontainebleau scale lookup
routes         id, number (unique, includes hidden routes), suggested_grade -> grades,
               setter_id -> profiles, hidden bool not null default false,
               hidden_at timestamptz, created_at
ticks          id, route_id -> routes, user_id -> profiles,
               suggested_grade -> grades, liked bool default false, created_at,
               unique (route_id, user_id)
```

**Views (computed, not stored):**

- `route_stats`: per visible route (`hidden = false`), the tick count, points per climber
  (`CASE WHEN count = 1 AND the only ticker = setter THEN 50 ELSE 100 / count END`),
  likes and median suggested grade (by `grades.sort_order`).
- `leaderboard`: per user, the sum of points across ticks on visible routes, tick count and rank. Ties share a rank.

Use `security_invoker` views, or expose the leaderboard through an RPC, so the views respect RLS.

## 3. Fontainebleau grades

- One shared grade list feeds both the route form and the tick dialog:
  `3, 4, 4+, 5, 5+, 6A, 6A+, 6B, 6B+, 6C, 6C+, 7A, 7A+, 7B, 7B+, 7C, 7C+, 8A, 8A+, 8B, 8B+, 8C`
  Trim to the range the gym actually sets.
- The `grades` lookup table is referenced by foreign key from `routes.suggested_grade` and `ticks.suggested_grade`, so invalid values are rejected server-side.
- The median is used instead of the mean to be robust against outlier votes. Grades are ordinal, so it works on `sort_order` and maps back to a label.

## 4. Hide and restore (instead of delete)

- Nothing is ever removed. `routes.hidden` is set to true by the admin; ticks and likes stay intact.
- `route_stats` and `leaderboard` filter on `hidden = false`, so a hidden route contributes no points and no tick count. Restoring brings everything back exactly as it was.
- Only the admin can change `hidden`. A trigger (or column-level policy) blocks non-admins from changing it, so a setter editing their own route cannot un-hide it.
- Route DELETE is disabled for everyone through RLS.
- The tick insert policy requires `routes.hidden = false`. Existing ticks on a hidden route are preserved but frozen.
- `routes.number` stays unique across hidden routes too, so a restore can never collide with a newly added route that reused the number. The add form shows "number already used (hidden by admin)" in that case.
- **UI:** the admin sees a **Hide** button with a confirm dialog ("This removes the route and its points from the leaderboard. You can restore it later."). A **"Show hidden routes"** toggle lists hidden routes in a muted style with a **Restore** button. Regular users never see hidden routes.

## 5. Security (RLS and triggers)

- **Profiles:** a trigger on `auth.users` auto-creates a profile on signup. Users can read all profiles and update only their own display name. `is_admin` cannot be changed from the client; set it manually for the single admin account in the SQL editor.
- **Routes:** authenticated users can read visible routes (the admin also sees hidden ones). Insert is allowed when `setter_id = auth.uid()`. Only the admin can update `hidden`. No deletes.
- **Ticks:** everyone can read. Insert is allowed only when `user_id = auth.uid()`, the competition status is `running`, and the route is not hidden. Users can delete or change their own ticks only while `running`, to fix mistakes.
- **Competition row:** only the admin can update it (start or finish).

## 6. UI layout (single page, mobile-first)

1. **Header:** site title, competition status badge, login/register or user menu, and the admin's Start/Finish button.
2. **Leaderboard (top):** rank, name, points and ticks. Updates live through Supabase realtime. The current user's row is highlighted.
3. **Routes and ticking (below):** a table with route number, suggested grade (median), setter, climber count, points currently on offer, likes and a Tick button. Ticking opens a small dialog with a Fontainebleau grade dropdown, a thumbs-up checkbox and a Confirm button. Ticked routes show a checkmark and an Undo option.
4. **Add route:** a form with route number and a grade dropdown, visible to logged-in users.
5. **Admin controls:** Hide button on each route row, "Show hidden routes" toggle with Restore buttons.
6. **Not logged in:** leaderboard and routes are visible read-only, with a "register" prompt in place of the tick buttons.
7. A short "How scoring works" note, since a route's value falls as more climbers tick it.

## 6b. Phone support (Android and iOS browsers)

The site is used mainly on phones in the browser (Safari on iOS, Chrome on Android), so mobile is the primary target and desktop is secondary.

**Layout and touch**
- `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`. Use `dvh` units and `env(safe-area-inset-*)` padding so iOS Safari's changing toolbars and the notch do not cut off content.
- The routes table becomes a **card list** on narrow screens: one card per route showing number, grade, points on offer and a large Tick button. A real table is used only on wide screens.
- The leaderboard shows the top 10 plus the current user's own row (pinned), with a "Show all" expander, so it does not push the routes list off-screen.
- Tap targets are at least 44x44 px. Nothing relies on hover.
- The Tick dialog is a **bottom sheet** (thumb-reachable), with the grade select, a large thumbs-up toggle and a full-width Confirm button.
- A sticky route-number filter or search box at the top of the routes list. Climbers will usually look up a route by its number.
- Form inputs use a font size of at least 16 px, otherwise iOS Safari zooms in on focus.
- Grade dropdowns are native `<select>` elements, which give the OS picker on both platforms.
- Correct `autocomplete`, `inputmode` and `type` attributes on login fields so password managers and keyboards behave. Use password login rather than magic links, because on iOS a magic link often opens in a different browser than the one the user started in.

**Connectivity and lifecycle**
- Gym reception is often poor. Every write shows a pending state, a clear error toast and a retry. Buttons are disabled while a request is in flight to prevent double taps.
- Phones suspend background tabs and drop websockets. On `visibilitychange` (and the `online` event), re-fetch the data and resubscribe to realtime.
- Sessions persist in `localStorage` through supabase-js, so users stay logged in. iOS Safari may clear site storage after about 7 days of non-use, which is fine for a one-day event.

**Optional extras**
- A web manifest and icon so the site can be added to the home screen (no service worker needed).
- A QR code linking to the site, for printing at the venue.
- Respect `prefers-color-scheme` (dark mode), which is useful in dim gyms.

## 6c. Environments: test vs live

Two separate Supabase projects (free tier allows two active projects), one codebase.

- **Test project:** used for development and rehearsals, with fake accounts. A mistake here cannot touch the real event.
- **Live project:** created clean for the event. Real users never see test data.
- **Same code, different keys:** `schema.sql` is run unchanged in both projects. Only `config.js` (Supabase URL and anon key) differs.
- **Local testing:** run the site locally (`python -m http.server`) with `config.js` pointing at the test project.
- **Live deployment:** GitHub Pages serves the repo with the live `config.js`. Keep the test config as `config.test.js` (committed, since anon keys are public by design) and the live one as `config.js`, so switching is a file copy or rename rather than editing keys by hand.
- **TEST banner:** `config.js` has an `ENV` value (`"test"` or `"live"`). When it is `"test"`, the UI shows a prominent "TEST" banner, so nobody confuses the two sites.
- **Admin:** set `is_admin` separately in each project.
- **`reset.sql`:** wipes ticks and routes and sets the competition status back to `setup`. Use it for rerunning the test project and for a dress rehearsal on the live project the day before. It never touches `profiles` or the admin flag unless asked to.

**Go-live checklist**
1. Create the live Supabase project and run `schema.sql`.
2. Register your account on the live site, then set `is_admin = true` for it in the SQL editor.
3. Confirm the competition status is `setup`.
4. Point `config.js` at the live project (`ENV = "live"`).
5. Add the GitHub Pages URL to the live project's Auth redirect URLs.
6. Smoke test with one real phone: register, add a route, start the competition, tick, hide and restore, then run `reset.sql` to clear the test data.
7. Open the live project the day before the event, since free projects pause after about a week of inactivity.

## 7. Build steps

1. **Supabase setup:** create the project, then run one SQL script with the tables, `grades` seed, views, triggers, RLS policies and a seed `competition` row. Create your account through the site and flip `is_admin` for it.
2. **Project skeleton:** `index.html`, `style.css`, `app.js`, `config.js` (URL, anon key and `ENV`), plus `config.test.js`. Create the test project first and build against it.
3. **Auth:** register, login, logout and session handling.
4. **Routes:** list, add (with grade dropdown), admin Hide/Restore.
5. **Competition control:** status badge and admin start/finish.
6. **Ticking:** tick dialog with grade dropdown and thumbs-up, insert, undo, and disabling buttons unless status is `running`.
7. **Leaderboard:** query the view and subscribe to realtime changes on `ticks` and `routes`.
8. **Polish:** loading and error states, validation (duplicate route numbers), and the mobile behaviors in section 6b (card layout, bottom sheet, reconnect on resume).
9. **Deploy:** push to GitHub and enable Pages. Add the Pages URL to Supabase's Auth redirect URLs.
10. **Test with several accounts:**
    - RLS rules, including direct API calls by non-admins attempting to hide, restore or delete routes
    - Scoring edge cases: setter alone (50 points), setter plus others, a route hidden and restored
    - Hiding a route removes its points from the leaderboard immediately; restoring brings them back unchanged
    - Competition-state gating of ticks
    - **On real devices:** at least one iPhone (Safari) and one Android phone (Chrome), at small screen sizes (about 360 px wide). Check no zoom on input focus, that the bottom sheet is not hidden by the browser toolbar, that the leaderboard updates after the phone wakes from sleep, and behavior on a throttled or offline connection.

## 8. Risks and edge cases

- **Free-tier pausing:** a Supabase project pauses after about a week of inactivity. Open it the day before the event.
- **Scores shift as people tick:** by design, but explain it on the page.
- **Hiding a route changes everyone's scores:** reversible, but users may be confused. An optional note on the page ("a route was hidden by the admin") would help.
- **Abuse:** with open registration, anyone with the URL can sign up. Optionally add a join code, checked in the signup trigger.

## 9. Deliverables

- `schema.sql`: tables, grades seed, views, RLS and triggers
- `reset.sql`: clears ticks and routes and sets the status back to `setup`
- The static site: `index.html`, `style.css`, `app.js`, `config.js`, `config.test.js`
- `README.md`: Supabase setup for test and live, setting the admin, the go-live checklist, deploying to GitHub Pages
