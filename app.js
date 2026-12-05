(() => {
  'use strict';

  const cfg = window.APP_CONFIG || {};
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => String(Math.round(Number(n) * 10) / 10);

  if (cfg.ENV === 'test') $('#test-banner').hidden = false;

  const notConfigured = !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY ||
    /YOUR-/.test(cfg.SUPABASE_URL) || /YOUR-/.test(cfg.SUPABASE_ANON_KEY);
  if (notConfigured || typeof supabase === 'undefined') {
    const el = $('#setup-error');
    el.hidden = false;
    el.textContent = notConfigured
      ? 'Not configured yet: put your Supabase URL and anon key in config.js (see README).'
      : 'Could not load the Supabase library. Check your connection and reload.';
    $('#status-badge').textContent = 'offline';
    return;
  }

  const sb = supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  const state = {
    user: null, profile: null, status: null, soloMode: 'half', scoresVisible: true,
    grades: [], routes: [], hiddenRoutes: [], leaderboard: [], myTicks: new Map(),
    showHidden: false, showAllLb: false, filter: '', gen: 0, loaded: false,
  };
  const isAdmin = () => !!state.profile?.is_admin;
  const running = () => state.status === 'running';
  const canSee = () => state.scoresVisible || isAdmin();   // the database enforces this; the page just mirrors it

  // ───────── UI helpers ─────────

  function toast(msg, { error = false, retry = null } = {}) {
    const el = document.createElement('div');
    el.className = 'toast' + (error ? ' error' : '');
    el.append(Object.assign(document.createElement('span'), { textContent: msg }));
    if (retry) {
      const b = document.createElement('button');
      b.textContent = 'Retry';
      b.onclick = () => { el.remove(); retry(); };
      el.append(b);
    }
    $('#toasts').append(el);
    setTimeout(() => el.remove(), error ? 8000 : 3000);
  }

  function errMsg(e) {
    if (!navigator.onLine) return 'You appear to be offline.';
    if (e?.code === '42501') return 'Not allowed right now (is the competition running?).';
    return e?.message || 'Something went wrong.';
  }

  // Disables the button while the request is in flight (prevents double taps); toast + retry on failure.
  async function withPending(btn, fn) {
    if (btn) {
      if (btn.disabled) return false;
      btn.disabled = true;
      btn.dataset.label = btn.textContent;
      btn.textContent = '…';
    }
    try {
      await fn();
      return true;
    } catch (e) {
      toast(errMsg(e), { error: true, retry: () => withPending(null, fn) });
      return false;
    } finally {
      if (btn?.isConnected) { btn.disabled = false; btn.textContent = btn.dataset.label; }
    }
  }

  function fillGrades(select, selected) {
    select.innerHTML = state.grades
      .map((g) => `<option value="${esc(g)}"${g === selected ? ' selected' : ''}>${esc(g)}</option>`).join('');
  }

  // ───────── Data ─────────

  async function loadProfile() {
    if (!state.user) { state.profile = null; return; }
    const { data } = await sb.from('profiles').select('*').eq('id', state.user.id).maybeSingle();
    state.profile = data;
  }

  async function loadAll() {
    const gen = ++state.gen;
    const uid = state.user?.id;
    const q = [
      sb.from('competition').select('*').eq('id', 1).single(),
      sb.from('route_stats').select('*').order('number'),
      sb.from('leaderboard').select('*').order('rank').order('display_name'),
      uid ? sb.from('ticks').select('route_id,suggested_grade,liked').eq('user_id', uid) : Promise.resolve({ data: [] }),
      isAdmin() && state.showHidden
        ? sb.from('routes').select('id,number,suggested_grade,setter_id,hidden_at').eq('hidden', true).order('number')
        : Promise.resolve({ data: [] }),
    ];
    if (!state.grades.length) q.push(sb.from('grades').select('grade').order('sort_order'));
    const res = await Promise.all(q);
    const failed = res.find((r) => r.error);
    if (failed) throw failed.error;
    if (gen !== state.gen) return; // a newer load superseded this one
    state.status = res[0].data.status;
    state.soloMode = res[0].data.setter_solo_mode;
    state.scoresVisible = res[0].data.scores_visible !== false;
    state.routes = res[1].data;
    state.leaderboard = res[2].data;
    state.myTicks = new Map(res[3].data.map((t) => [t.route_id, t]));
    state.hiddenRoutes = res[4].data;
    if (res[5]) {
      state.grades = res[5].data.map((g) => g.grade);
      fillGrades($('#add-grade'), '6A');
    }
    state.loaded = true;
    render();
  }

  let refreshTimer;
  function scheduleRefresh(delay = 250) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => loadAll().catch((e) =>
      toast(errMsg(e), { error: true, retry: () => scheduleRefresh(0) })), delay);
  }

  // ───────── Realtime (re-subscribed after phone sleep / reconnect) ─────────

  let channel;
  function subscribe() {
    if (channel) sb.removeChannel(channel);
    channel = sb.channel('live-' + Math.random().toString(36).slice(2));
    for (const table of ['ticks', 'routes', 'competition', 'profiles']) {
      channel.on('postgres_changes', { event: '*', schema: 'public', table }, () => scheduleRefresh());
    }
    channel.subscribe();
  }
  function resume() { scheduleRefresh(0); subscribe(); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) resume(); });
  window.addEventListener('online', resume);

  // ───────── Rendering ─────────

  function render() {
    renderHeader();
    renderSolo();
    renderLeaderboard();
    renderRoutes();
  }

  function renderHeader() {
    const badge = $('#status-badge');
    badge.className = 'badge ' + (state.status || '');
    badge.textContent = { setup: 'Not started', running: 'Running', finished: 'Finished' }[state.status] || '…';

    $('#auth-area').innerHTML = state.user
      ? `<span>${esc(state.profile?.display_name || 'You')}${isAdmin() ? ' (admin)' : ''}</span>
         <button class="btn small" data-action="logout">Log out</button>`
      : `<button class="btn small primary" data-action="open-auth">Log in / Register</button>`;

    const admin = $('#admin-controls');
    if (isAdmin()) {
      admin.innerHTML = state.status === 'setup'
        ? '<button class="btn small primary" data-action="set-status" data-status="running">Start competition</button>'
        : state.status === 'running'
          ? '<button class="btn small danger" data-action="set-status" data-status="finished">Finish</button>'
          : '<button class="btn small" data-action="set-status" data-status="running">Resume</button>';
    } else admin.innerHTML = '';

    $('#add-route-form').hidden = !state.user || state.status === 'finished';
    $('#hidden-toggle').hidden = !isAdmin();
    $('#unknown-wrap').hidden = !isAdmin();
  }

  const SOLO_LABELS = { none: 'No points', half: '50 points', full: 'Full points' };
  const SOLO_TEXT = {
    none: 'a setter who is the only one to have climbed their own route gets 0 points.',
    half: 'a setter who is the only one to have climbed their own route gets 50 points.',
    full: 'a setter who is the only one to have climbed their own route gets the full 100 points.',
  };
  function renderSolo() {
    $('#solo-text').textContent = 'Setters: ' + SOLO_TEXT[state.soloMode];
    const box = $('#solo-setting');
    box.hidden = !isAdmin();
    if (!isAdmin()) return;
    const seg = (items, current, action, attr) => `<div class="segmented" role="group">${items.map(([v, label]) =>
      `<button class="btn${v === current ? ' primary' : ''}" data-action="${action}" data-${attr}="${v}" aria-pressed="${v === current}">${label}</button>`).join('')}</div>`;
    box.innerHTML = `<h3>Live scores for players</h3>
      ${seg([['show', 'Visible'], ['hide', 'Hidden']], state.scoresVisible ? 'show' : 'hide', 'set-scores', 'mode')}
      <p class="muted">${state.scoresVisible ? 'Everyone can see the leaderboard, points and who ticked what.'
        : 'Players see no scores, points or other climbers\' ticks (only their own). You, the admin, still see everything.'}</p>
      <h3 style="margin-top:1rem">Setter's points on a route nobody else has climbed</h3>
      ${seg(Object.entries(SOLO_LABELS), state.soloMode, 'set-solo', 'mode')}`;
  }

  function renderLeaderboard() {
    const lb = state.leaderboard;
    const uid = state.user?.id;
    $('#export-btn').hidden = !canSee();
    if (!canSee()) {
      $('#leaderboard').innerHTML = '<p class="muted">🙈 Scores are hidden by the organiser for now. Keep climbing — they will be revealed later!</p>';
      return;
    }
    if (!lb.length) { $('#leaderboard').innerHTML = '<p class="muted">No one has registered yet.</p>'; return; }
    const top = state.showAllLb ? lb : lb.slice(0, 10);
    const mine = uid && !top.some((r) => r.user_id === uid) ? lb.find((r) => r.user_id === uid) : null;
    const row = (r, cls = '') => `<tr class="${r.user_id === uid ? 'me ' : ''}${cls}">
      <td>${r.rank}</td><td><button class="namebtn" data-action="show-climber" data-id="${r.user_id}">${esc(r.display_name)}</button></td><td class="num">${r.ticks}</td><td class="num">${fmt(r.points)}</td></tr>`;
    $('#leaderboard').innerHTML = `
      <table class="lb"><thead><tr><th>#</th><th>Climber</th><th class="num">Ticks</th><th class="num">Points</th></tr></thead>
      <tbody>${top.map((r) => row(r)).join('')}${mine ? row(mine, 'pinned') : ''}</tbody></table>
      ${lb.length > 10 ? `<button class="btn small" data-action="toggle-lb" style="margin-top:.5rem">${state.showAllLb ? 'Show top 10' : `Show all (${lb.length})`}</button>` : ''}`;
  }

  function setterCell(r) {
    if (r.setter_id) {
      return canSee() ? `<button class="namebtn" data-action="show-climber" data-id="${r.setter_id}">${esc(r.setter_name)}</button>` : esc(r.setter_name);
    }
    const canClaim = state.user && state.status !== 'finished';
    return `<span class="setter"><span class="muted">Unknown</span>${canClaim
      ? `<button class="btn small" data-action="claim" data-id="${r.route_id}" data-number="${r.number}">I set this</button>` : ''}</span>`;
  }

  function actionCell(r) {
    if (!state.user) return '<button class="btn" data-action="open-auth">Register to tick</button>';
    const t = state.myTicks.get(r.route_id);
    if (t) {
      return `<div class="btns"><span class="ticked-mark">✓ Ticked${t.liked ? ' 👍' : ''}</span>` +
        (running() ? `<button class="btn" data-action="undo" data-id="${r.route_id}">Undo</button>` : '') + '</div>';
    }
    if (!running()) return `<button class="btn" disabled>${state.status === 'setup' ? 'Not started' : 'Closed'}</button>`;
    return `<button class="btn primary" data-action="tick" data-id="${r.route_id}">Tick</button>`;
  }

  function renderRoutes() {
    const f = state.filter.trim();
    const match = (n) => !f || String(n).includes(f);
    const rows = state.routes.filter((r) => match(r.number)).map((r) => `
      <tr>
        <td class="rnum" data-label="Route">${canSee() ? `<button class="namebtn" data-action="show-route" data-id="${r.route_id}">#${r.number}</button>` : `#${r.number}`}</td>
        <td data-label="Grade">${esc(r.median_grade || r.suggested_grade)}</td>
        <td data-label="Setter">${setterCell(r)}</td>
        ${canSee() ? `<td data-label="Climbers">${r.tick_count}</td>
        <td data-label="Points each">${fmt(r.points)}</td>
        <td data-label="👍">${r.likes}</td>` : ''}
        <td class="actions">${actionCell(r)}${isAdmin()
          ? `<div class="btns" style="margin-top:.4rem"><button class="btn small danger" data-action="hide" data-id="${r.route_id}" data-number="${r.number}">Hide</button>${r.setter_id
            ? `<button class="btn small" data-action="clear-setter" data-id="${r.route_id}" data-number="${r.number}">Unknown setter</button>` : ''}</div>` : ''}</td>
      </tr>`);
    const hidden = (isAdmin() && state.showHidden ? state.hiddenRoutes : []).filter((r) => match(r.number)).map((r) => `
      <tr class="hidden-route">
        <td class="rnum" data-label="Route">#${r.number} <small>(hidden)</small></td>
        <td data-label="Grade">${esc(r.suggested_grade)}</td>
        <td data-label="Setter">${esc(nameOf(r.setter_id))}</td><td data-label="Climbers"></td><td data-label="Points each"></td><td data-label="👍"></td>
        <td class="actions"><div class="btns"><button class="btn" data-action="restore" data-id="${r.id}">Restore</button>
          <button class="btn danger" data-action="delete" data-id="${r.id}" data-number="${r.number}">Delete</button></div></td>
      </tr>`);
    if (!state.loaded) return;
    if (!rows.length && !hidden.length) {
      $('#routes').innerHTML = `<p class="muted">${f ? 'No route with that number.' : 'No routes yet. Add the first one!'}</p>`;
      return;
    }
    $('#routes').innerHTML = `<table class="routes">
      <thead><tr><th>Route</th><th>Grade</th><th>Setter</th>${canSee() ? '<th>Climbers</th><th>Points each</th><th>👍</th>' : ''}<th></th></tr></thead>
      <tbody>${rows.join('')}${hidden.join('')}</tbody></table>`;
  }


  // ───────── Details sheet: who ticked a route / what a climber ticked ─────────

  const nameOf = (uid) => state.leaderboard.find((r) => r.user_id === uid)?.display_name || 'Unknown';
  function openDetail(title, html) {
    $('#detail-title').textContent = title;
    $('#detail-body').innerHTML = html;
    if (!$('#detail-dialog').open) $('#detail-dialog').showModal();
  }
  $('#detail-close').onclick = () => $('#detail-dialog').close();
  const nameBtn = (uid) => `<button class="namebtn" data-action="show-climber" data-id="${uid}">${esc(nameOf(uid))}</button>`;

  async function showRoute(routeId) {
    const r = state.routes.find((x) => x.route_id === routeId);
    if (!r || !canSee()) return;
    openDetail(`Route #${r.number} · ${r.median_grade || r.suggested_grade}`, '<p class="muted">Loading…</p>');
    await withPending(null, async () => {
      const { data, error } = await sb.from('ticks').select('user_id,suggested_grade,liked,created_at')
        .eq('route_id', routeId).order('created_at');
      if (error) throw error;
      $('#detail-body').innerHTML = `<p class="muted">Set by ${r.setter_id ? nameBtn(r.setter_id) : 'unknown'} · ${data.length} climber${data.length === 1 ? '' : 's'} · ${fmt(r.points)} points each</p>` +
        (data.length
          ? `<ul class="detail-list">${data.map((t) => `<li>${nameBtn(t.user_id)}<span class="muted">${esc(t.suggested_grade)}${t.liked ? ' 👍' : ''}</span></li>`).join('')}</ul>`
          : '<p>Nobody has ticked this route yet.</p>');
    });
  }

  async function showClimber(userId) {
    const c = state.leaderboard.find((x) => x.user_id === userId);
    if (!c || !canSee()) return;
    openDetail(c.display_name, '<p class="muted">Loading…</p>');
    await withPending(null, async () => {
      const { data, error } = await sb.from('ticks').select('route_id,suggested_grade,liked').eq('user_id', userId);
      if (error) throw error;
      const byId = new Map(state.routes.map((x) => [x.route_id, x]));
      const rows = data.filter((t) => byId.has(t.route_id))
        .map((t) => ({ ...t, route: byId.get(t.route_id) })).sort((a, b) => a.route.number - b.route.number);
      $('#detail-body').innerHTML = `<p class="muted">Rank ${c.rank} · ${fmt(c.points)} points · ${rows.length} tick${rows.length === 1 ? '' : 's'}</p>` +
        (rows.length
          ? `<ul class="detail-list">${rows.map((t) => `<li><button class="namebtn" data-action="show-route" data-id="${t.route_id}">Route #${t.route.number}</button>
              <span class="muted">${esc(t.suggested_grade)}${t.liked ? ' 👍' : ''} · ${fmt(t.route.points)} pts</span></li>`).join('')}</ul>`
          : '<p>No ticks yet.</p>');
    });
  }

  // ───────── Export: climbers x routes matrix (CSV) ─────────

  const CSV_SEP = ';';        // Finnish Excel expects ';' (Google Sheets detects it automatically)
  const CSV_DECIMAL = ',';    // decimal comma to match; change to '.' for English-locale Excel
  const csvCell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;           // stop names being read as spreadsheet formulas
    return /[;"\n\r,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const num = (n) => String(Math.round(Number(n) * 100) / 100).replace('.', CSV_DECIMAL);

  async function fetchAllTicks() {            // PostgREST returns at most 1000 rows per request
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from('ticks').select('route_id,user_id').order('id').range(from, from + 999);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) return rows;
    }
  }

  async function exportMatrix() {
    await loadAll();
    const ticks = await fetchAllTicks();
    const routes = state.routes;                                   // visible routes, sorted by number
    const ticked = new Set(ticks.map((t) => t.user_id + ':' + t.route_id));
    const lines = [['Rank', 'Climber', 'Points', 'Ticks', ...routes.map((r) => '#' + r.number)]];
    for (const c of state.leaderboard) {
      lines.push([c.rank, c.display_name, num(c.points), c.ticks,
        ...routes.map((r) => (ticked.has(c.user_id + ':' + r.route_id) ? 1 : ''))]);
    }
    lines.push(['', 'Climbers per route', '', '', ...routes.map((r) => r.tick_count)]);
    lines.push(['', 'Points each', '', '', ...routes.map((r) => num(r.points))]);
    const csv = '﻿' + lines.map((l) => l.map(csvCell).join(CSV_SEP)).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `kaki-results-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ───────── Actions ─────────

  const actions = {
    'open-auth': () => openAuth('login'),
    forgot: () => { setAuthMode('reset'); $('#auth-msg').textContent = 'Enter your email and choose a new password.'; },
    'set-scores': (btn) => {
      const scores_visible = btn.dataset.mode === 'show';
      if (scores_visible === state.scoresVisible) return;
      if (!scores_visible && !confirm('Hide scores from players? They will see no leaderboard, points or other climbers\' ticks until you show them again.')) return;
      return withPending(btn, async () => {
        const { data, error } = await sb.from('competition').update({ scores_visible }).eq('id', 1).select();
        if (error) throw error;
        if (!data.length) throw new Error('Only the admin can change this setting.');
        await loadAll();
      });
    },
    claim: (btn) => {
      if (!confirm(`Claim route #${btn.dataset.number} as yours? You become its setter (if you are the only climber of it you get the setter's solo points).`)) return;
      return withPending(btn, async () => {
        const { error } = await sb.rpc('claim_route', { p_route_id: Number(btn.dataset.id) });
        if (error) throw error;
        toast(`Route #${btn.dataset.number} is now yours.`);
        await loadAll();
      });
    },
    'clear-setter': (btn) => {
      if (!confirm(`Make the setter of route #${btn.dataset.number} unknown again? Anyone can then claim it.`)) return;
      return withPending(btn, async () => {
        const { data, error } = await sb.from('routes').update({ setter_id: null }).eq('id', Number(btn.dataset.id)).select();
        if (error) throw error;
        if (!data.length) throw new Error('Only the admin can change a route\'s setter.');
        await loadAll();
      });
    },
    'show-route': (btn) => showRoute(Number(btn.dataset.id)),
    'show-climber': (btn) => showClimber(btn.dataset.id),
    export: (btn) => withPending(btn, exportMatrix),
    'toggle-lb': () => { state.showAllLb = !state.showAllLb; renderLeaderboard(); },

    logout: (btn) => withPending(btn, async () => {
      const { error } = await sb.auth.signOut();
      if (error) throw error;
    }),

    'set-status': (btn) => {
      const status = btn.dataset.status;
      if (status === 'finished' && !confirm('Finish the competition? Ticking will be locked.')) return;
      if (status === 'running' && !confirm('Start the competition? Users will be able to tick routes.')) return;
      return withPending(btn, async () => {
        const { data, error } = await sb.from('competition').update({ status }).eq('id', 1).select();
        if (error) throw error;
        if (!data.length) throw new Error('Only the admin can change the competition status.');
        await loadAll();
      });
    },

    'set-solo': (btn) => {
      const setter_solo_mode = btn.dataset.mode;
      if (setter_solo_mode === state.soloMode) return;
      return withPending(btn, async () => {
        const { data, error } = await sb.from('competition').update({ setter_solo_mode }).eq('id', 1).select();
        if (error) throw error;
        if (!data.length) throw new Error('Only the admin can change this setting.');
        await loadAll();
      });
    },

    tick: (btn) => openTick(Number(btn.dataset.id)),

    undo: (btn) => withPending(btn, async () => {
      const { error } = await sb.from('ticks').delete()
        .eq('route_id', Number(btn.dataset.id)).eq('user_id', state.user.id);
      if (error) throw error;
      await loadAll();
    }),

    hide: (btn) => {
      if (!confirm(`Hide route #${btn.dataset.number}? This removes the route and its points from the leaderboard. You can restore it later.`)) return;
      return setHidden(btn, Number(btn.dataset.id), true);
    },
    delete: (btn) => {
      if (!confirm(`Permanently delete hidden route #${btn.dataset.number}? Its ticks are deleted too and this cannot be undone. The number can then be used again.`)) return;
      return withPending(btn, async () => {
        const { data, error } = await sb.from('routes').delete().eq('id', Number(btn.dataset.id)).select();
        if (error) throw error;
        if (!data.length) throw new Error('Only the admin can delete hidden routes.');
        toast(`Route #${btn.dataset.number} deleted.`);
        await loadAll();
      });
    },
    restore: (btn) => setHidden(btn, Number(btn.dataset.id), false),
  };

  function setHidden(btn, id, hidden) {
    return withPending(btn, async () => {
      const { data, error } = await sb.from('routes').update({ hidden }).eq('id', id).select();
      if (error) throw error;
      if (!data.length) throw new Error('Only the admin can hide or restore routes.');
      await loadAll();
    });
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn && actions[btn.dataset.action]) actions[btn.dataset.action](btn);
  });

  $('#filter').addEventListener('input', (e) => { state.filter = e.target.value; renderRoutes(); });
  $('#show-hidden').addEventListener('change', (e) => {
    state.showHidden = e.target.checked;
    loadAll().catch((err) => toast(errMsg(err), { error: true }));
  });

  // Add route
  $('#add-route-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const number = parseInt($('#add-number').value, 10);
    if (!(number > 0)) return toast('Enter a route number.', { error: true });
    withPending($('#add-submit'), async () => {
      const unknown = isAdmin() && $('#add-unknown').checked;
      const { error } = await sb.from('routes')
        .insert({ number, suggested_grade: $('#add-grade').value, setter_id: unknown ? null : state.user.id });
      if (error?.code === '23505') {
        toast(`Route #${number} already exists (it may be hidden by the admin).`, { error: true });
        return;
      }
      if (error) throw error;
      $('#add-number').value = '';
      toast(`Route #${number} added.`);
      await loadAll();
    });
  });

  // Tick sheet
  let tickRoute = null;
  function openTick(routeId) {
    tickRoute = state.routes.find((r) => r.route_id === routeId);
    if (!tickRoute) return;
    $('#tick-title').textContent = `Tick route #${tickRoute.number}`;
    fillGrades($('#tick-grade'), tickRoute.median_grade || tickRoute.suggested_grade);
    $('#tick-liked').checked = false;
    $('#tick-dialog').showModal();
  }
  $('#tick-cancel').onclick = () => $('#tick-dialog').close();
  $('#tick-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const route = tickRoute;
    withPending($('#tick-submit'), async () => {
      const { error } = await sb.from('ticks').insert({
        route_id: route.route_id, user_id: state.user.id,
        suggested_grade: $('#tick-grade').value, liked: $('#tick-liked').checked,
      });
      if (error && error.code !== '23505') throw error; // 23505 = already ticked, just refresh
      $('#tick-dialog').close();
      await loadAll();
    });
  });

  // Auth sheet
  let authMode = 'login';
  function openAuth(mode) {
    setAuthMode(mode);
    $('#auth-msg').textContent = '';
    $('#auth-dialog').showModal();
  }
  function setAuthMode(mode) {
    authMode = mode;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.mode === mode));
    $('#name-label').hidden = mode !== 'register';
    $('#auth-name').required = mode === 'register';
    $('#pw-text').textContent = mode === 'reset' ? 'New password' : 'Password';
    $('#code-label').hidden = mode !== 'reset';
    $('#forgot').hidden = mode !== 'login';
    $('#auth-password').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
    $('#auth-submit').textContent = { register: 'Register', reset: 'Set new password', login: 'Log in' }[mode];
  }
  document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => setAuthMode(t.dataset.mode)));
  $('#auth-cancel').onclick = () => $('#auth-dialog').close();
  $('#auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const email = $('#auth-email').value.trim();
    const password = $('#auth-password').value;
    withPending($('#auth-submit'), async () => {
      if (authMode === 'reset') {
        const { error } = await sb.rpc('reset_password',
          { p_email: email, p_new_password: password, p_code: $('#auth-code').value.trim() || null });
        if (error) throw error;
        const { error: e2 } = await sb.auth.signInWithPassword({ email, password });
        if (e2) throw e2;
        toast('Password changed. You are logged in.');
        $('#auth-dialog').close();
        return;
      }
      if (authMode === 'register') {
        const display_name = $('#auth-name').value.trim();
        const { data, error } = await sb.auth.signUp({ email, password, options: { data: { display_name } } });
        if (error) throw error;
        if (!data.session) { $('#auth-msg').textContent = 'Check your email to confirm your account, then log in.'; return; }
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
      $('#auth-dialog').close();
    });
  });

  sb.auth.onAuthStateChange((event, session) => {
    if (event !== 'SIGNED_IN' && event !== 'SIGNED_OUT') return;
    state.user = session?.user ?? null;
    state.showHidden = false;
    $('#show-hidden').checked = false;
    // Don't await supabase calls inside this callback (can deadlock); defer.
    setTimeout(async () => {
      await loadProfile();
      scheduleRefresh(0);
    }, 0);
  });

  // Keep the sticky filter bar directly under the (variable-height) header.
  const syncHeader = () => document.documentElement.style.setProperty('--topbar-h', $('.topbar').offsetHeight + 'px');
  window.addEventListener('resize', syncHeader);
  new ResizeObserver(syncHeader).observe($('.topbar'));

  // ───────── Start ─────────

  (async () => {
    try {
      const { data } = await sb.auth.getSession();
      state.user = data.session?.user ?? null;
      await loadProfile();
      await loadAll();
    } catch (e) {
      toast(errMsg(e), { error: true, retry: () => scheduleRefresh(0) });
      $('#routes').innerHTML = '<p class="muted">Could not load data.</p>';
      $('#leaderboard').innerHTML = '<p class="muted">Could not load data.</p>';
    }
    subscribe();
  })();
})();
