/**
 * pgmock.mjs — Tiruan PostgREST/Supabase di memori untuk pengujian Node.
 * Mengembalikan { fetch, tables, seed } agar app.mjs bisa diuji tanpa jaringan.
 * Mendukung subset yang dipakai aplikasi: select/order/limit/offset, filter
 * eq/neq/lt/gt/in/not.in, insert (+on_conflict ignore/merge), patch, delete, rpc app_kv_gc.
 */
export function createPgMock(seed) {
  const tables = {};
  const rowSeq = {};
  function ensure(t) { if (!tables[t]) { tables[t] = []; rowSeq[t] = 0; } return tables[t]; }
  // seed: { tableLower: [ {col: val, ...}, ... ] }  (kolom huruf kecil; _row ditambahkan otomatis)
  Object.keys(seed || {}).forEach(t => { ensure(t); (seed[t] || []).forEach(r => { const row = Object.assign({}, r); if (row._row == null) row._row = ++rowSeq[t]; else rowSeq[t] = Math.max(rowSeq[t], row._row); tables[t].push(row); }); });

  const dec = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  function parseList(raw) { // "(\"a\",\"b\")" atau "(a,b)"
    let s = dec(raw).trim();
    if (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1);
    if (!s) return [];
    return s.split(',').map(x => { x = x.trim(); if (x.startsWith('"') && x.endsWith('"')) x = x.slice(1, -1); return dec(x); });
  }
  function parseQuery(qs) {
    const out = { select: null, order: null, limit: null, offset: 0, onConflict: null, filters: [] };
    (qs || '').split('&').filter(Boolean).forEach(pair => {
      const i = pair.indexOf('=');
      const key = pair.slice(0, i); const valRaw = pair.slice(i + 1);
      if (key === 'select') out.select = dec(valRaw).split(',').map(s => s.trim());
      else if (key === 'order') out.order = dec(valRaw);
      else if (key === 'limit') out.limit = +dec(valRaw);
      else if (key === 'offset') out.offset = +dec(valRaw);
      else if (key === 'on_conflict') out.onConflict = dec(valRaw).split(',');
      else {
        const m = valRaw.match(/^(not\.in|in|eq|neq|lt|gt|lte|gte)\.(.*)$/s);
        if (m) out.filters.push({ col: key, op: m[1], raw: m[2] });
      }
    });
    return out;
  }
  function match(row, f) {
    const v = row[f.col];
    if (f.op === 'in' || f.op === 'not.in') { const list = parseList(f.raw).map(String); const has = list.indexOf(String(v)) >= 0; return f.op === 'in' ? has : !has; }
    const target = dec(f.raw);
    if (f.op === 'eq') return String(v) === target;
    if (f.op === 'neq') return String(v) !== target;
    const a = f.col === 'exp' || /_at$|time$|deadline|timestamp|_seen|_saved/i.test(f.col) ? Date.parse(v) : Number(v);
    const b = f.col === 'exp' || /_at$|time$|deadline|timestamp|_seen|_saved/i.test(f.col) ? Date.parse(target) : Number(target);
    if (f.op === 'lt') return a < b; if (f.op === 'gt') return a > b; if (f.op === 'lte') return a <= b; if (f.op === 'gte') return a >= b;
    return false;
  }
  function project(row, select) {
    if (!select) { const o = {}; Object.keys(row).forEach(k => o[k] = row[k]); return o; }
    const o = {}; select.forEach(c => { if (c === '_row' || c in row) o[c] = row[c]; }); return o;
  }
  function resp(status, body) { const txt = body == null ? '' : JSON.stringify(body); return Promise.resolve({ status, text: () => Promise.resolve(txt) }); }

  function doFetch(url, init) {
    init = init || {}; const method = (init.method || 'GET').toUpperCase();
    const prefer = (init.headers && (init.headers.Prefer || init.headers.prefer)) || '';
    const u = String(url); const rel = u.split('/rest/v1/')[1] || '';
    const qIdx = rel.indexOf('?');
    const table = (qIdx >= 0 ? rel.slice(0, qIdx) : rel);
    const q = parseQuery(qIdx >= 0 ? rel.slice(qIdx + 1) : '');
    if (table === 'rpc/app_kv_gc') { const t = ensure('app_kv'); tables['app_kv'] = t.filter(r => !(r.exp && Date.parse(r.exp) < Date.now())); return resp(200, null); }
    const rows = ensure(table);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const wantRep = /return=representation/.test(prefer);

    if (method === 'GET') {
      let r = rows.filter(row => q.filters.every(f => match(row, f)));
      if (q.order) { const [col, dir] = q.order.split('.'); r = r.slice().sort((a, b) => { const x = a[col], y = b[col]; const c = (Number(x) || x) < (Number(y) || y) ? -1 : (Number(x) || x) > (Number(y) || y) ? 1 : 0; return dir === 'desc' ? -c : c; }); }
      if (q.offset) r = r.slice(q.offset);
      if (q.limit != null) r = r.slice(0, q.limit);
      return resp(200, r.map(row => project(row, q.select)));
    }
    if (method === 'POST') {
      const list = Array.isArray(body) ? body : [body];
      const inserted = [];
      const ignore = /resolution=ignore-duplicates/.test(prefer);
      const merge = /resolution=merge-duplicates/.test(prefer);
      for (const b of list) {
        let conflict = null;
        if (q.onConflict) conflict = rows.find(row => q.onConflict.every(c => String(row[c]) === String(b[c])));
        if (conflict) {
          if (merge) { Object.assign(conflict, b); inserted.push(conflict); }
          // ignore → lewati (tidak masuk inserted)
          continue;
        }
        const row = Object.assign({}, b); if (row._row == null) row._row = ++rowSeq[table]; rows.push(row); inserted.push(row);
      }
      return resp(201, wantRep ? inserted.map(row => project(row, q.select)) : null);
    }
    if (method === 'PATCH') {
      const hit = rows.filter(row => q.filters.every(f => match(row, f)));
      hit.forEach(row => Object.assign(row, body));
      return resp(200, wantRep ? hit.map(row => project(row, q.select)) : null);
    }
    if (method === 'DELETE') {
      const keep = []; const del = [];
      rows.forEach(row => (q.filters.every(f => match(row, f)) ? del : keep).push(row));
      tables[table] = keep;
      return resp(200, wantRep ? del.map(row => project(row, q.select)) : null);
    }
    return resp(405, { message: 'method' });
  }
  return { fetch: doFetch, tables, seed: s => { Object.keys(s).forEach(t => { ensure(t); s[t].forEach(r => { const row = Object.assign({}, r); if (row._row == null) row._row = ++rowSeq[t]; tables[t].push(row); }); }); } };
}
