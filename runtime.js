/* Arias Office standalone runtime.
   Gives the app the same small API it had inside Claude (window.claude.use('db' | 'mcp' | 'user' | 'downloads')),
   but backed by this phone's own storage plus the Google Sheet's Apps Script connection.
   Everything is saved on the phone first, so the app works offline; changes go to the sheet when online. */
(function () {
  'use strict';
  var LS = window.localStorage;
  var K = { conn: 'arias-conn', user: 'arias-user', store: 'arias-store', out: 'arias-outbox', sheet: 'arias-sheet-cache' };
  var SHEETS = 'Google Sheets', GCAL = 'Google Calendar';
  function jget(k, d) { try { var v = LS.getItem(k); return v ? JSON.parse(v) : d; } catch (_) { return d; } }
  function jset(k, v) { try { LS.setItem(k, JSON.stringify(v)); } catch (_) {} }
  function err(code, msg) { var e = new Error(msg || code); e.code = code; return e; }

  /* ---------- connection settings, from the setup link (#c=...) ---------- */
  function b64dec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return decodeURIComponent(escape(atob(s))); }
  (function readLink() {
    var m = /[#&]c=([A-Za-z0-9_\-+/=]+)/.exec(location.hash || '');
    if (!m) return;
    try { var c = JSON.parse(b64dec(m[1])); if (c && c.u && c.k) jset(K.conn, { url: c.u, key: c.k }); } catch (_) {}
    history.replaceState(null, '', location.pathname + location.search);
  })();
  var conn = jget(K.conn, null);
  var me = jget(K.user, null);

  /* ---------- talking to the Apps Script ---------- */
  function post(body, ms) {
    if (!conn) return Promise.reject(err('not_connected'));
    if (navigator.onLine === false) return Promise.reject(err('offline'));
    var ctl = window.AbortController ? new AbortController() : null;
    var t = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 30000);
    body.key = conn.key;
    return fetch(conn.url, { method: 'POST', body: JSON.stringify(body), redirect: 'follow', signal: ctl && ctl.signal })
      .then(function (r) { return r.json(); }, function () { throw err('offline'); })
      .then(function (j) {
        clearTimeout(t);
        if (!j || !j.ok) throw err(j && j.error === 'not_allowed' ? 'not_allowed' : 'tool_error', j && j.error);
        return j;
      }, function (e) { clearTimeout(t); throw e.code ? e : err('offline'); });
  }

  /* ---------- status pill (only shows when something is waiting or wrong) ---------- */
  var pill;
  var net = { online: navigator.onLine !== false, lastOk: 0, bad: '' };
  function showPill() {
    if (!document.body) return;
    if (!pill) { pill = document.createElement('div'); pill.id = 'netpill'; document.body.appendChild(pill); pill.onclick = function () { syncNow(true); }; }
    var n = outbox.length, txt = '';
    if (net.bad === 'not_allowed') txt = 'This phone isn’t connected. Open the setup link again.';
    else if (!net.online) txt = n ? 'Offline · ' + n + ' change' + (n > 1 ? 's' : '') + ' will sync' : 'Offline';
    else if (n && syncing) txt = 'Saving to the sheet…';
    else if (n) txt = n + ' change' + (n > 1 ? 's' : '') + ' waiting · tap to sync';
    pill.textContent = txt; pill.hidden = !txt;
  }

  /* ---------- local records + outbox ---------- */
  var store = jget(K.store, null) || { rev: 0, recs: {} };
  var outbox = jget(K.out, []);
  function recs(col) { return store.recs[col] || (store.recs[col] = {}); }
  function saveStore() { jset(K.store, store); }
  function saveOut() { jset(K.out, outbox); showPill(); }
  var listeners = {}; // col -> [cb]
  function snapshot(col, changes, fromCache) {
    var r = recs(col);
    var docs = Object.keys(r).map(function (id) { return mkSnapDoc(id, r[id].data, pending(col, id)); });
    return { docs: docs, empty: !docs.length, size: docs.length, metadata: { fromCache: !!fromCache, hasPendingWrites: outbox.some(function (o) { return o.col === col; }) },
      docChanges: function () { return changes || docs.map(function (d) { return { type: 'added', doc: d }; }); } };
  }
  function mkSnapDoc(id, data, pend) { return { id: id, exists: !!data, data: function () { return data ? JSON.parse(JSON.stringify(data)) : undefined; }, metadata: { hasPendingWrites: !!pend, fromCache: false } }; }
  function pending(col, id) { return outbox.some(function (o) { return o.col === col && o.id === id; }); }
  function emit(col, changes) {
    (listeners[col] || []).forEach(function (l) { try { l(snapshot(col, changes, false)); } catch (e) { console.error(e); } });
  }
  var syncTimer = null;
  function localWrite(col, id, data) {
    var at = Date.now(), r = recs(col), had = !!r[id];
    if (data === null) delete r[id]; else r[id] = { data: data, at: at };
    saveStore();
    outbox = outbox.filter(function (o) { return !(o.col === col && o.id === id); });
    outbox.push({ col: col, id: id, at: at, deleted: data === null, data: data });
    saveOut();
    emit(col, [{ type: data === null ? 'removed' : had ? 'modified' : 'added', doc: mkSnapDoc(id, data, true) }]);
    clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, 1200);
    return Promise.resolve();
  }
  function genId() { var a = new Uint8Array(10); crypto.getRandomValues(a); return Array.prototype.map.call(a, function (b) { return 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]; }).join(''); }
  function docRef(col, id) {
    id = id || genId();
    return {
      id: id,
      set: function (data) { return localWrite(col, id, JSON.parse(JSON.stringify(data))); },
      update: function (part) { var cur = recs(col)[id]; var d = Object.assign({}, cur ? cur.data : {}, JSON.parse(JSON.stringify(part))); return localWrite(col, id, d); },
      delete: function () { return localWrite(col, id, null); },
      get: function () { var c = recs(col)[id]; return Promise.resolve(mkSnapDoc(id, c ? c.data : null, false)); }
    };
  }
  var db = {
    collection: function (col) {
      return {
        doc: function (id) { return docRef(col, id); },
        onSnapshot: function (cb, onErr) {
          (listeners[col] = listeners[col] || []).push(cb);
          setTimeout(function () { cb(snapshot(col, null, store.rev === 0)); }, 0);
          return function () { listeners[col] = (listeners[col] || []).filter(function (x) { return x !== cb; }); };
        }
      };
    }
  };

  var syncing = false, again = false;
  function syncNow(manual) {
    if (!conn) return Promise.resolve();
    if (syncing) { again = true; return Promise.resolve(); }
    syncing = true; showPill();
    var sent = outbox.slice();
    return post({ action: 'sync', since: store.rev, changes: sent }, 45000).then(function (j) {
      net.online = true; net.bad = ''; net.lastOk = Date.now();
      // drop what the sheet now has (unless it was changed again meanwhile)
      outbox = outbox.filter(function (o) { return !sent.some(function (s) { return s.col === o.col && s.id === o.id && s.at === o.at; }); });
      saveOut();
      var byCol = {}, firstLoad = store.rev === 0;
      (j.rows || []).forEach(function (row) {
        if (pending(row.col, row.id)) return; // our newer change is still on its way
        var r = recs(row.col), cur = r[row.id];
        var data = row.deleted ? null : row.data;
        var same = (cur ? JSON.stringify(cur.data) : 'null') === JSON.stringify(data);
        if (same) return;
        if (data === null) delete r[row.id]; else r[row.id] = { data: data, at: row.at };
        (byCol[row.col] = byCol[row.col] || []).push({ type: data === null ? 'removed' : cur ? 'modified' : 'added', doc: mkSnapDoc(row.id, data, false) });
      });
      store.rev = Math.max(store.rev, j.rev || 0); saveStore();
      Object.keys(listeners).forEach(function (col) { if (byCol[col] || firstLoad) emit(col, byCol[col] || []); });
      if (manual === true) toast(outbox.length ? 'Some changes are still waiting' : 'Everything is saved to the sheet');
    }, function (e) {
      if (e.code === 'not_allowed') net.bad = 'not_allowed';
      if (e.code === 'offline') net.online = false;
      if (manual === true) toast(e.code === 'offline' ? 'No internet. Your changes are safe on this phone.' : 'The sheet didn’t answer. Try again in a moment.');
    }).then(function () {
      syncing = false; showPill();
      if (again) { again = false; setTimeout(syncNow, 300); }
    });
  }
  function toast(t) { var el = document.getElementById('toast'); if (el && window.__ariasToast) window.__ariasToast(t); else console.log(t); }

  /* ---------- the price sheet + calendar, in the same shape the connector gave ---------- */
  var sheetCache = jget(K.sheet, {});
  var watchers = [];
  function readValues(ranges) {
    return post({ action: 'values', ranges: ranges }).then(function (j) {
      var now = Date.now();
      ranges.forEach(function (r) { if (j.values[r]) sheetCache[r] = { values: j.values[r], at: now }; });
      jset(K.sheet, sheetCache); net.online = true; showPill();
      return j.values;
    });
  }
  function refetchWatchers() {
    var live = watchers.filter(function (w) { return !w.off; });
    if (!live.length) return Promise.resolve();
    var ranges = live.map(function (w) { return w.range; }).filter(function (r, i, a) { return a.indexOf(r) === i; });
    return readValues(ranges).then(function (vals) {
      live.forEach(function (w) { var v = vals[w.range]; if (v) w.cb({ type: 'data', result: { payload: { values: v }, cache: { storedAt: sheetCache[w.range].at } } }); else w.cb({ type: 'error', error: { code: 'tool_error' } }); });
    }, function (e) {
      if (e.code === 'offline') { net.online = false; showPill(); }
      live.forEach(function (w) {
        if (e.code === 'not_allowed') w.cb({ type: 'error', error: { code: 'server_not_connected' } });
        else if (e.code === 'offline' && sheetCache[w.range]) w.cb({ type: 'error', error: { code: 'offline' } });
        else w.cb({ type: 'error', error: { code: e.code || 'offline' } });
      });
    });
  }
  var refetchSoon = null;
  function scheduleRefetch() { clearTimeout(refetchSoon); refetchSoon = setTimeout(refetchWatchers, 50); }
  function cal(op, a) {
    // events made earlier through Claude's calendar connector carry the plain event id; Apps Script wants the iCal id
    if (a.eventId && String(a.eventId).indexOf('@') < 0) a = Object.assign({}, a, { eventId: a.eventId + '@google.com' });
    var ev = { summary: a.summary, description: a.description, startTime: a.startTime, endTime: a.endTime, allDay: a.allDay, colorId: a.colorId, location: a.location, eventId: a.eventId };
    return post({ action: 'cal', op: op, event: ev }).then(function (j) { return { payload: { id: j.id } }; });
  }
  var mcp = {
    callTool: function (server, tool, args) {
      args = args || {};
      if (server === SHEETS) {
        if (tool === 'get_values') return readValues([args.range]).then(function (v) { return { payload: { values: v[args.range] || [] } }; });
        if (tool === 'update_values') return post({ action: 'update', range: args.range, values: args.values }).then(function () { return { payload: {} }; });
        if (tool === 'append_values') return post({ action: 'append', range: args.range, values: args.values }).then(function () { return { payload: {} }; });
      }
      if (server === GCAL) {
        if (tool === 'create_event') return cal('create', args);
        if (tool === 'update_event') return cal('update', args);
        if (tool === 'delete_event') return cal('delete', args);
      }
      return Promise.reject(err('tool_error', 'unknown tool'));
    },
    watchTool: function (server, tool, args, cb, opts) {
      var w = { range: args.range, cb: cb, off: false };
      watchers.push(w);
      var c = sheetCache[w.range];
      if (c) setTimeout(function () { if (!w.off) cb({ type: 'data', result: { payload: { values: c.values }, cache: { storedAt: c.at } } }); }, 0);
      scheduleRefetch();
      return function () { w.off = true; watchers = watchers.filter(function (x) { return x !== w; }); };
    },
    invalidate: function () { return refetchWatchers(); },
    describeTool: function () { return Promise.resolve({ inputSchema: {} }); }
  };

  /* ---------- who is using this phone ---------- */
  var user = {
    id: function () { return Promise.resolve(me ? 'u:' + me : null); },
    profiles: function (ids) { var o = {}; (ids || []).forEach(function (id) { if (/^u:/.test(id)) o[id] = { name: id.slice(2) }; }); return Promise.resolve(o); }
  };

  /* ---------- first run: connect this phone ---------- */
  var ready = new Promise(function (resolve) {
    function done() { resolve(); }
    if (conn && me) return done();
    document.addEventListener('DOMContentLoaded', function () { setupScreen(done); });
  });
  function setupScreen(done) {
    var el = document.createElement('div'); el.id = 'setup';
    el.innerHTML = '<div class="box"><img src="assets/arias-mark.png" alt="Arias"><div class="sw">OFFICE</div>' +
      (conn ? '' : '<p>Open the setup link Edgar sent you on this phone, or paste it here.</p><input id="su-link" placeholder="Setup link" autocomplete="off">') +
      '<p>Who is using this phone?</p><input id="su-name" placeholder="Your first name" autocomplete="given-name">' +
      '<button id="su-go">Start</button><small id="su-msg"></small></div>';
    document.body.appendChild(el);
    var go = el.querySelector('#su-go');
    go.onclick = function () {
      var msg = el.querySelector('#su-msg');
      if (!conn) {
        var link = (el.querySelector('#su-link').value || '').trim();
        var m = /[#&]c=([A-Za-z0-9_\-+/=]+)/.exec(link);
        try { var c = m && JSON.parse(b64dec(m[1])); if (c && c.u && c.k) { conn = { url: c.u, key: c.k }; jset(K.conn, conn); } } catch (_) {}
        if (!conn) { msg.textContent = 'That link doesn’t look right. Copy the whole link Edgar sent.'; return; }
      }
      var n = (el.querySelector('#su-name').value || '').trim();
      if (!n) { msg.textContent = 'Type your name first.'; return; }
      me = n; jset(K.user, me);
      el.remove(); done();
    };
  }

  /* ---------- keep in step ---------- */
  window.addEventListener('online', function () { net.online = true; showPill(); syncNow(); scheduleRefetch(); });
  window.addEventListener('offline', function () { net.online = false; showPill(); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { syncNow(); scheduleRefetch(); } });
  setInterval(function () { if (document.visibilityState === 'visible') syncNow(); }, 60000);
  setInterval(function () { if (document.visibilityState === 'visible') refetchWatchers(); }, 300000);
  document.addEventListener('DOMContentLoaded', showPill);

  window.claude = {
    use: function (name) {
      return ready.then(function () {
        if (name === 'db') { setTimeout(syncNow, 0); return db; }
        if (name === 'mcp') return mcp;
        if (name === 'user') return user;
        return null; // downloads: the app falls back to a normal browser download
      });
    }
  };
  window.ariasSync = syncNow;

  /* ---------- offline shell ---------- */
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
  }
})();
