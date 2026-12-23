import { createHash, randomUUID } from 'node:crypto';
/**
 * app.mjs — Backend Sistem Ujian Online sebagai Supabase Edge Function.
 * Port dari Google Apps Script. Ditulis JavaScript murni (ESM) agar:
 *   - jalan apa adanya di Deno (Edge Function), dan
 *   - bisa diuji di Node memakai tiruan PostgREST (fetch disuntik).
 *
 * makeApi({ env, fetch }) dibuat SATU per permintaan (request-scoped), jadi memo
 * di memori (readObjects_, _cfgMemo) tidak bocor antar permintaan di isolate yang hangat.
 *
 * Pengganti layanan Apps Script:
 *   - PropertiesService  → tabel app_kv (exp = NULL)
 *   - CacheService       → tabel app_kv (exp = waktu kedaluwarsa)
 *   - LockService        → kunci berbasis app_kv (insert-if-absent + lease)
 *   - UrlFetchApp        → fetch
 *   - Utilities digest    → node:crypto
 */

export const APP_VERSION = '3.0.0';

/* ====================== Konstanta skema (dari Config.gs) ====================== */
const SHEET = {
  CONFIG: 'CONFIG', MAPEL: 'MAPEL', KELAS: 'KELAS', SISWA: 'SISWA', BANK: 'BANK_SOAL',
  UJIAN: 'UJIAN', PESERTA: 'PESERTA_UJIAN', JAWABAN: 'JAWABAN', PELANGGARAN: 'PELANGGARAN', LOG: 'LOG_AKTIVITAS'
};
const SCHEMA = {
  CONFIG: ['ID', 'SETTING', 'VALUE', 'DESCRIPTION'],
  MAPEL: ['Mapel_ID', 'Nama_Mapel', 'Kode_Mapel', 'Status', 'Created_At'],
  KELAS: ['Kelas_ID', 'Nama_Kelas', 'Jurusan', 'Tingkat', 'Status', 'Created_At'],
  SISWA: ['Siswa_ID', 'Nama_Siswa', 'Kelas_ID', 'NISN', 'Status', 'Created_At', 'Updated_At'],
  BANK_SOAL: ['Soal_ID', 'Mapel_ID', 'Kelas_ID', 'Kategori', 'Tipe_Soal', 'Pertanyaan', 'Gambar_URL',
    'Pilihan_A', 'Pilihan_B', 'Pilihan_C', 'Pilihan_D', 'Pilihan_E', 'Jawaban_Benar', 'Bobot',
    'Pembahasan', 'Status', 'Created_At', 'Updated_At'],
  UJIAN: ['Ujian_ID', 'Nama_Ujian', 'Mapel_ID', 'Kelas_ID', 'Jumlah_Soal', 'Durasi_Menit', 'Acak_Soal',
    'Acak_Pilihan', 'Status', 'Tanggal_Mulai', 'Tanggal_Selesai', 'Created_At',
    'Mode', 'Tampilan_Hasil', 'Izinkan_Ulang', 'Max_Pelanggaran', 'Auto_Stop', 'Kategori'],
  PESERTA_UJIAN: ['Session_ID', 'Ujian_ID', 'Nama_Siswa', 'Kelas', 'Mapel', 'Start_Time', 'End_Time',
    'Status', 'Violation_Count', 'Browser', 'Device', 'IP_Info', 'Score', 'Correct', 'Wrong', 'Unanswered',
    'Deadline', 'Total_Soal', 'Kelas_ID', 'Mapel_ID', 'Name_Key', 'Assigned_Questions',
    'Answers_JSON', 'Last_Saved', 'Detail_Saved', 'Last_Seen', 'Paused_Ms', 'Pause_Count', 'Siswa_ID', 'Client_State'],
  JAWABAN: ['Session_ID', 'Soal_ID', 'Nomor_Soal', 'Jawaban_Siswa', 'Jawaban_Benar', 'Is_Correct', 'Timestamp'],
  PELANGGARAN: ['Violation_ID', 'Session_ID', 'Nama_Siswa', 'Jenis_Pelanggaran', 'Timestamp', 'Detail', 'Severity'],
  LOG_AKTIVITAS: ['Timestamp', 'Aktor', 'Aksi', 'Detail']
};
const DEFAULT_CONFIG = [
  ['APP_NAME', 'SISTEM UJIAN ONLINE', ''], ['SCHOOL_NAME', 'SMK Negeri 1 Murung Pudak', ''], ['LOGO_URL', '', ''],
  ['DEFAULT_DURATION', '60', ''], ['DEFAULT_QUESTION_COUNT', '20', ''], ['KKM', '75', ''],
  ['DEFAULT_ACAK_SOAL', 'TRUE', ''], ['DEFAULT_ACAK_PILIHAN', 'TRUE', ''], ['MAX_VIOLATIONS', '3', ''],
  ['AUTO_STOP_ON_MAX', 'FALSE', ''], ['AUTO_SUBMIT', 'TRUE', ''], ['DEFAULT_TAMPILAN_HASIL', 'NILAI', ''],
  ['DEFAULT_MODE', 'UJIAN', ''], ['FINISH_MESSAGE', 'Terima kasih. Jawaban Anda telah tersimpan. Silakan tunggu arahan pengawas.', ''],
  ['OFFLINE_PAUSE', 'TRUE', ''], ['OFFLINE_MAX_PAUSE_MINUTES', '300', ''], ['TEMA_LATAR', 'SUTRA', ''],
  ['EFEK_KACA', 'OPTIK', ''], ['KUNCI_PERANGKAT', 'TRUE', ''], ['COLLECT_DEVICE_INFO', 'FALSE', ''], ['ADMIN_SESSION_MINUTES', '120', ''],
  ['ADMIN_PASSWORD', '(hash)', ''], ['APP_VERSION', APP_VERSION, '']
];
const EDITABLE_CONFIG = ['APP_NAME', 'SCHOOL_NAME', 'LOGO_URL', 'DEFAULT_DURATION', 'DEFAULT_QUESTION_COUNT', 'KKM',
  'DEFAULT_ACAK_SOAL', 'DEFAULT_ACAK_PILIHAN', 'MAX_VIOLATIONS', 'AUTO_STOP_ON_MAX', 'AUTO_SUBMIT',
  'DEFAULT_TAMPILAN_HASIL', 'DEFAULT_MODE', 'FINISH_MESSAGE', 'COLLECT_DEVICE_INFO', 'ADMIN_SESSION_MINUTES',
  'OFFLINE_PAUSE', 'OFFLINE_MAX_PAUSE_MINUTES', 'TEMA_LATAR', 'EFEK_KACA', 'KUNCI_PERANGKAT'];

const SESSION_STATUS = { STARTED: 'STARTED', IN_PROGRESS: 'IN_PROGRESS', SUBMITTED: 'SUBMITTED', AUTO_SUBMITTED: 'AUTO_SUBMITTED', BLOCKED: 'BLOCKED' };
const FINAL_STATUSES = ['SUBMITTED', 'AUTO_SUBMITTED', 'BLOCKED'];
const STATUS_LABEL = { STARTED: 'Dimulai', IN_PROGRESS: 'Mengerjakan', SUBMITTED: 'Selesai', AUTO_SUBMITTED: 'Selesai Otomatis', BLOCKED: 'Dihentikan' };
const GRACE_MS = 90 * 1000, PAUSE_MIN_MS = 5 * 1000, AUTO_RESUME_MIN_MS = 2 * 60 * 1000, SEEN_DB_EVERY_S = 120;

const DB_PAGE = 1000, DB_CHUNK = 400;

/* Cache lintas-permintaan untuk tabel referensi yang jarang berubah. Bertahan di
   isolate yang hangat sehingga pembacaan berulang (CONFIG/MAPEL/KELAS/SISWA/UJIAN)
   tidak memukul database tiap permintaan. Dibatasi TTL dan di-invalidasi saat tulis. */
const XCACHE = new Map();
const XCACHE_TTL_MS = 15000;
const XCACHEABLE = { CONFIG: 1, MAPEL: 1, KELAS: 1, SISWA: 1, UJIAN: 1 };
const DB_DATES = {
  MAPEL: ['Created_At'], KELAS: ['Created_At'], SISWA: ['Created_At', 'Updated_At'], BANK_SOAL: ['Created_At', 'Updated_At'],
  UJIAN: ['Tanggal_Mulai', 'Tanggal_Selesai', 'Created_At'],
  PESERTA_UJIAN: ['Start_Time', 'End_Time', 'Deadline', 'Last_Saved', 'Last_Seen'],
  JAWABAN: ['Timestamp'], PELANGGARAN: ['Timestamp'], LOG_AKTIVITAS: ['Timestamp']
};
const DB_NUMS = {
  CONFIG: ['ID'], BANK_SOAL: ['Bobot'], UJIAN: ['Jumlah_Soal', 'Durasi_Menit', 'Max_Pelanggaran'],
  PESERTA_UJIAN: ['Violation_Count', 'Score', 'Correct', 'Wrong', 'Unanswered', 'Total_Soal', 'Paused_Ms', 'Pause_Count'], JAWABAN: ['Nomor_Soal']
};
const DB_BOOLS = { UJIAN: ['Acak_Soal', 'Acak_Pilihan', 'Izinkan_Ulang', 'Auto_Stop'], JAWABAN: ['Is_Correct'] };
const VERSIONED_TABLES = ['CONFIG', 'MAPEL', 'KELAS', 'SISWA', 'UJIAN', 'BANK_SOAL'];

const DEFAULT_ADMIN_PASSWORD = 'admin123', HASH_ITER = 300;
const TZ_OFFSET_MS = 8 * 3600 * 1000; // Asia/Makassar (WITA, UTC+8, tanpa DST)

/* ====================== Error aman-pengguna ====================== */
export class AppError extends Error {
  constructor(message, code) { super(message); this.name = 'AppError'; this.code = code || 'APP'; }
}
const MSG_STUDENT_ERR = 'Terjadi gangguan koneksi. Jawaban Anda yang sudah tersimpan tetap aman. Silakan coba kembali.';
const MSG_ADMIN_ERR = 'Terjadi kesalahan pada server. Coba lagi atau hubungi admin.';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ====================== Pabrik API (per permintaan) ====================== */
export function makeApi({ env, fetch }) {
  env = env || {};
  const doFetch = fetch;
  // memo per-permintaan
  const _objs = {};
  let _cfgMemo = null;

  /* -------------------- util nilai -------------------- */
  const toClient_ = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  const bool_ = v => v === true || /^(true|ya|yes|y|1|on|aktif)$/i.test(String(v == null ? '' : v).trim());
  const str_ = (v, max) => { const s = String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim(); return max ? s.slice(0, max) : s; };
  const num_ = (v, def) => { const n = Number(v); return (String(v == null ? '' : v).trim() !== '' && isFinite(n)) ? n : def; };
  const round2_ = n => Math.round(n * 100) / 100;
  const normName_ = s => String(s || '').replace(/\s+/g, ' ').trim().toUpperCase();
  function cleanStudentName_(s) {
    const n = String(s || '').replace(/\s+/g, ' ').trim();
    if (n.length < 3) throw new AppError('Nama siswa minimal 3 huruf.', 'VALIDATION');
    if (n.length > 60) throw new AppError('Nama siswa maksimal 60 karakter.', 'VALIDATION');
    if (!/^[\p{L}\p{M}][\p{L}\p{M}' .\-]*$/u.test(n)) throw new AppError('Nama hanya boleh berisi huruf, spasi, titik, tanda petik, atau tanda hubung.', 'VALIDATION');
    return n;
  }
  const parseIds_ = v => {
    const s = String(v == null ? '' : v).trim();
    if (!s || /^(all|semua)$/i.test(s)) return ['ALL'];
    return s.split(/[,;]/).map(x => x.trim()).filter(Boolean);
  };
  const idsMatch_ = (list, id) => !list || !list.length || list.indexOf('ALL') >= 0 || list.indexOf(id) >= 0;

  /* -------------------- waktu (UTC+8 tetap) -------------------- */
  const toMs_ = v => {
    if (v === null || v === undefined || v === '') return 0;
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number') return v;
    const n = Number(v); if (isFinite(n) && String(v).trim() !== '') return n;
    const p = Date.parse(v); return isNaN(p) ? 0 : p;
  };
  const pad2 = n => (n < 10 ? '0' : '') + n;
  function fmt_(d, pattern) {
    const ms = d instanceof Date ? d.getTime() : toMs_(d);
    if (!ms) return '';
    const t = new Date(ms + TZ_OFFSET_MS);
    const Y = t.getUTCFullYear(), Mo = pad2(t.getUTCMonth() + 1), D = pad2(t.getUTCDate());
    const H = pad2(t.getUTCHours()), Mi = pad2(t.getUTCMinutes()), S = pad2(t.getUTCSeconds());
    return String(pattern || 'dd/MM/yyyy HH:mm')
      .replace('yyyy', Y).replace('MM', Mo).replace('dd', D)
      .replace('HH', H).replace('mm', Mi).replace('ss', S).replace('yyyyMMdd', '' + Y + Mo + D);
  }
  function parseLocalDate_(s) {
    s = String(s || '').trim(); if (!s) return null;
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/) || s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) throw new AppError('Format tanggal tidak valid: ' + s, 'VALIDATION');
    const y = +m[1], mo = +m[2], d = +m[3], h = +(m[4] || 0), mi = +(m[5] || 0);
    return new Date(Date.UTC(y, mo - 1, d, h, mi) - TZ_OFFSET_MS);
  }

  /* -------------------- kripto & ID -------------------- */
  const sha256Hex_ = s => createHash('sha256').update(String(s), 'utf8').digest('hex');
  const uuid_ = () => randomUUID();
  const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function randomCode_(len) {
    let out = '';
    while (out.length < len) {
      const hex = uuid_().replace(/-/g, '');
      for (let i = 0; i + 1 < hex.length && out.length < len; i += 2) out += ID_ALPHABET[parseInt(hex.substr(i, 2), 16) % ID_ALPHABET.length];
    }
    return out;
  }
  const genSessionId_ = () => 'EXAM-' + fmt_(new Date(), 'yyyyMMdd') + '-' + randomCode_(6);
  function hash32_(str) { let h = 2166136261 >>> 0; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; }
  function mulberry32_(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function shuffle_(arr, rng) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = arr[i]; arr[i] = arr[j]; arr[j] = t; } return arr; }

  /* -------------------- koneksi PostgREST -------------------- */
  let _conf = null;
  function sbConf_() {
    if (_conf) return _conf;
    const url = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
    const key = String(env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY || '').trim();
    if (!url || !key) throw new AppError('Database belum terhubung (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum diset).', 'NO_DB');
    if (!/^https:\/\//i.test(url)) throw new AppError('SUPABASE_URL harus diawali https://', 'NO_DB');
    _conf = { url, key, legacy: /^eyJ/.test(key) };
    return _conf;
  }
  const tbl_ = n => String(n).toLowerCase();
  const col_ = c => String(c).toLowerCase();
  const inList_ = (name, map, c) => (map[name] || []).indexOf(c) >= 0;
  function dbError_(code, text) {
    let j = {}; try { j = JSON.parse(text); } catch (e) { /* non-json */ }
    const pg = String(j.code || '');
    if (pg === '23505') return new AppError('Data dengan ID/nilai yang sama sudah ada.', 'DUPLICATE');
    if (pg === '42P01' || pg === 'PGRST205' || pg === 'PGRST204') return new AppError('Tabel database belum lengkap. Jalankan Supabase.sql & migrate-v3.sql.', 'NO_TABLE');
    if (code === 401 || code === 403) return new AppError('Kunci API Supabase ditolak.', 'DB_AUTH');
    return new AppError('Terjadi kesalahan database. Coba lagi atau hubungi admin.', 'DB_ERROR');
  }
  async function sb_(method, path, opt) {
    opt = opt || {};
    const c = sbConf_();
    const headers = { apikey: c.key, Accept: 'application/json' };
    if (c.legacy) headers.Authorization = 'Bearer ' + c.key;
    Object.keys(opt.headers || {}).forEach(k => { headers[k] = opt.headers[k]; });
    const init = { method: method.toUpperCase(), headers };
    if (opt.body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opt.body); }
    let last = '';
    for (let i = 0; i < 3; i++) {
      let res;
      try { res = await doFetch(c.url + '/rest/v1/' + path, init); }
      catch (e) { last = String(e); await sleep(250 * (i + 1)); continue; }
      const code = res.status;
      const text = await res.text();
      if (code >= 200 && code < 300) return text ? JSON.parse(text) : null;
      if (code === 429 || code >= 500) { last = code + ' ' + text.slice(0, 200); await sleep(300 * (i + 1)); continue; }
      throw dbError_(code, text);
    }
    throw new AppError('Database sedang tidak dapat dihubungi. Coba lagi sebentar lagi.', 'DB_UNAVAILABLE');
  }

  /* -------------------- konversi baris -------------------- */
  function fromDb_(name, r) {
    const o = { _row: r._row };
    SCHEMA[name].forEach(k => {
      let v = r[col_(k)];
      if (v === null || v === undefined) v = '';
      else if (typeof v === 'string' && inList_(name, DB_DATES, k)) v = new Date(v);
      o[k] = v;
    });
    return o;
  }
  function toDb_(name, obj) {
    const out = {};
    SCHEMA[name].forEach(k => {
      let v = obj[k];
      if (v === undefined) return;
      if (v === null || v === '') { out[col_(k)] = null; return; }
      if (inList_(name, DB_DATES, k)) { const d = v instanceof Date ? v : new Date(toMs_(v)); out[col_(k)] = isNaN(d.getTime()) ? null : d.toISOString(); }
      else if (inList_(name, DB_NUMS, k)) { const n = Number(v); out[col_(k)] = isFinite(n) ? n : null; }
      else if (inList_(name, DB_BOOLS, k)) out[col_(k)] = bool_(v);
      else out[col_(k)] = typeof v === 'string' ? v : String(v);
    });
    return out;
  }
  const selectCols_ = (name, cols) => ['_row'].concat((cols || SCHEMA[name]).map(col_)).join(',');

  /* -------------------- baca -------------------- */
  async function fetchAll_(name, cols, query) {
    const out = [];
    for (let off = 0; ; off += DB_PAGE) {
      const q = 'select=' + selectCols_(name, cols) + (query ? '&' + query : '') + '&order=_row.asc&limit=' + DB_PAGE + '&offset=' + off;
      const part = (await sb_('get', tbl_(name) + '?' + q)) || [];
      part.forEach(r => out.push(r));
      if (part.length < DB_PAGE) break;
    }
    return out;
  }
  async function readObjects_(name) {
    if (_objs[name]) return _objs[name];
    if (XCACHEABLE[name]) {
      const c = XCACHE.get(name);
      if (c && Date.now() - c.t < XCACHE_TTL_MS) { _objs[name] = c.data; return c.data; }
    }
    const out = (await fetchAll_(name)).map(r => fromDb_(name, r));
    _objs[name] = out;
    if (XCACHEABLE[name]) XCACHE.set(name, { t: Date.now(), data: out });
    return out;
  }
  async function readColumns_(name, cols, query) {
    return (await fetchAll_(name, cols, query)).map(r => {
      const o = { _row: r._row };
      cols.forEach(c => { let v = r[col_(c)]; if (v === null || v === undefined) v = ''; else if (typeof v === 'string' && inList_(name, DB_DATES, c)) v = new Date(v); o[c] = v; });
      return o;
    });
  }
  async function readLast_(name, n) {
    const q = 'select=' + selectCols_(name) + '&order=_row.desc&limit=' + n;
    return ((await sb_('get', tbl_(name) + '?' + q)) || []).map(r => fromDb_(name, r));
  }
  async function findObj_(name, col, value) {
    if (value === '' || value == null) return null;
    const q = 'select=' + selectCols_(name) + '&' + col_(col) + '=eq.' + encodeURIComponent(String(value)) + '&order=_row.asc&limit=1';
    const r = (await sb_('get', tbl_(name) + '?' + q)) || [];
    return r.length ? fromDb_(name, r[0]) : null;
  }
  async function readRowObj_(name, row) {
    const r = (await sb_('get', tbl_(name) + '?select=' + selectCols_(name) + '&_row=eq.' + encodeURIComponent(String(row)) + '&limit=1')) || [];
    if (r.length) return fromDb_(name, r[0]);
    const o = { _row: row }; SCHEMA[name].forEach(k => { o[k] = ''; }); return o;
  }
  async function readCells_(name, row, cols) {
    const r = (await sb_('get', tbl_(name) + '?select=' + cols.map(col_).join(',') + '&_row=eq.' + encodeURIComponent(String(row)) + '&limit=1')) || [];
    if (!r.length) return null;
    const o = {}; cols.forEach(c => { const v = r[0][col_(c)]; o[c] = v === null || v === undefined ? '' : v; }); return o;
  }
  async function findRows_(name, col, value) {
    if (value === '' || value == null) return [];
    const q = 'select=_row&' + col_(col) + '=eq.' + encodeURIComponent(String(value)) + '&order=_row.asc';
    const out = [];
    for (let off = 0; ; off += DB_PAGE) {
      const part = (await sb_('get', tbl_(name) + '?' + q + '&limit=' + DB_PAGE + '&offset=' + off)) || [];
      part.forEach(r => out.push(r._row));
      if (part.length < DB_PAGE) break;
    }
    return out;
  }
  async function findRow_(name, col, value) { const rows = await findRows_(name, col, value); return rows.length ? rows[0] : 0; }

  function bumpMemo_(name) { delete _objs[name]; XCACHE.delete(name); if (name === SHEET.CONFIG) _cfgMemo = null; }
  const cachedObjects_ = name => readObjects_(name); // cache lintas-permintaan dibuang; memo per-permintaan cukup

  /* -------------------- tulis -------------------- */
  function cellSafe_(v) {
    if (typeof v === 'string' && /^[=+@]/.test(v)) return "'" + v;
    if (typeof v === 'string' && /^-/.test(v) && !/^-\d+(\.\d+)?$/.test(v)) return "'" + v;
    return v;
  }
  async function appendObjects_(name, objs, opt) {
    if (!objs.length) return;
    const rows = objs.map(o => { const r = toDb_(name, o); SCHEMA[name].forEach(k => { if (r[col_(k)] === undefined) r[col_(k)] = null; }); return r; });
    let path = tbl_(name); const prefer = ['return=minimal'];
    if (opt && opt.ignoreDuplicates) { path += '?on_conflict=' + opt.ignoreDuplicates; prefer.push('resolution=ignore-duplicates'); }
    for (let i = 0; i < rows.length; i += DB_CHUNK) await sb_('post', path, { body: rows.slice(i, i + DB_CHUNK), headers: { Prefer: prefer.join(',') } });
    bumpMemo_(name);
  }
  const appendObjectAtomic_ = (name, obj) => appendObjects_(name, [obj]);
  async function updateRow_(name, row, patch) {
    await sb_('patch', tbl_(name) + '?_row=eq.' + encodeURIComponent(String(row)), { body: toDb_(name, patch), headers: { Prefer: 'return=minimal' } });
    bumpMemo_(name);
  }
  const setCell_ = (name, row, col, value) => { const p = {}; p[col] = value; return updateRow_(name, row, p); };
  async function updateRowUnlessIn_(name, row, patch, col, notIn) {
    const q = '?_row=eq.' + encodeURIComponent(String(row)) + '&' + col_(col) + '=not.in.(' + notIn.map(encodeURIComponent).join(',') + ')&select=_row';
    const r = (await sb_('patch', tbl_(name) + q, { body: toDb_(name, patch), headers: { Prefer: 'return=representation' } })) || [];
    bumpMemo_(name); return r.length > 0;
  }
  async function deleteWhere_(name, col, value) {
    if (value === '' || value == null) return;
    await sb_('delete', tbl_(name) + '?' + col_(col) + '=eq.' + encodeURIComponent(String(value)), { headers: { Prefer: 'return=minimal' } });
    bumpMemo_(name);
  }
  const inFilter_ = (col, values) => col_(col) + '=in.(' + values.map(v => encodeURIComponent('"' + String(v).replace(/["\\]/g, '') + '"')).join(',') + ')';
  async function deleteWhereIn_(name, col, values) {
    const list = (values || []).map(String).filter(Boolean); if (!list.length) return 0;
    for (let i = 0; i < list.length; i += 80) await sb_('delete', tbl_(name) + '?' + inFilter_(col, list.slice(i, i + 80)), { headers: { Prefer: 'return=minimal' } });
    bumpMemo_(name); return list.length;
  }
  async function updateWhereIn_(name, col, values, patch) {
    const list = (values || []).map(String).filter(Boolean); if (!list.length) return 0;
    const body = toDb_(name, patch);
    for (let i = 0; i < list.length; i += 80) await sb_('patch', tbl_(name) + '?' + inFilter_(col, list.slice(i, i + 80)), { body, headers: { Prefer: 'return=minimal' } });
    bumpMemo_(name); return list.length;
  }
  async function deleteRow_(name, row) { await sb_('delete', tbl_(name) + '?_row=eq.' + encodeURIComponent(String(row)), { headers: { Prefer: 'return=minimal' } }); bumpMemo_(name); }
  async function nextSeqId_(sheetName, colName, prefix, pad) {
    let max = 0; const re = new RegExp('^' + prefix + '-(\\d+)$');
    (await readObjects_(sheetName)).forEach(o => { const m = String(o[colName] || '').match(re); if (m) max = Math.max(max, Number(m[1])); });
    return function () { max += 1; return prefix + '-' + String(max).padStart(pad || 3, '0'); };
  }

  /* -------------------- app_kv: Properties + Cache + Lock -------------------- */
  const KV = 'app_kv';
  async function kvGet_(k) {
    const r = (await sb_('get', KV + '?select=v,exp&k=eq.' + encodeURIComponent(k) + '&limit=1')) || [];
    if (!r.length) return null;
    if (r[0].exp && Date.parse(r[0].exp) < Date.now()) return null;
    return r[0].v;
  }
  async function kvSet_(k, v, expMs) {
    const row = { k, v: String(v), exp: expMs ? new Date(expMs).toISOString() : null };
    await sb_('post', KV + '?on_conflict=k', { body: [row], headers: { Prefer: 'resolution=merge-duplicates,return=minimal' } });
  }
  async function kvDel_(k) { await sb_('delete', KV + '?k=eq.' + encodeURIComponent(k), { headers: { Prefer: 'return=minimal' } }); }
  // Properties (permanen)
  const props_ = {
    get: k => kvGet_(k),
    set: async obj => { for (const k of Object.keys(obj)) await kvSet_(k, obj[k], null); }
  };
  // Cache (ber-TTL)
  const cache_ = {
    get: k => kvGet_(k),
    put: (k, v, ttlSec) => kvSet_(k, v, Date.now() + Math.max(1, Math.min(ttlSec || 600, 21600)) * 1000),
    remove: k => kvDel_(k)
  };
  function clearMemo_() { Object.keys(_objs).forEach(k => delete _objs[k]); XCACHE.clear(); _cfgMemo = null; }
  async function cacheGetJSON_(key) { const s = await cache_.get(key); if (s == null) return null; try { return JSON.parse(s); } catch (e) { return null; } }
  async function cachePutJSON_(key, obj, ttlSec) { await cache_.put(key, JSON.stringify(obj), ttlSec); }
  async function cacheDel_(key) { await cache_.remove(key); }
  async function seedSalt_() { let s = await props_.get('SEED_SALT'); if (!s) { s = uuid_(); await props_.set({ SEED_SALT: s }); } return s; }
  async function withLock_(fn, waitMs, lockKey) {
    const token = uuid_(); const key = lockKey || 'LOCK_SCRIPT'; const lease = 30000; const deadline = Date.now() + (waitMs || 20000);
    for (;;) {
      await sb_('delete', KV + '?k=eq.' + key + '&exp=lt.' + encodeURIComponent(new Date().toISOString()), { headers: { Prefer: 'return=minimal' } }).catch(() => {});
      const r = (await sb_('post', KV + '?on_conflict=k', { body: [{ k: key, v: token, exp: new Date(Date.now() + lease).toISOString() }], headers: { Prefer: 'resolution=ignore-duplicates,return=representation' } })) || [];
      if (r.length && r[0].v === token) break;
      if (Date.now() > deadline) throw new AppError('Server sedang sibuk melayani banyak peserta. Mohon tunggu sebentar lalu coba lagi.', 'BUSY');
      await sleep(120);
    }
    try { return await fn(); }
    finally { await sb_('delete', KV + '?k=eq.' + key + '&v=eq.' + encodeURIComponent(token), { headers: { Prefer: 'return=minimal' } }).catch(() => {}); }
  }

  /* -------------------- gambar (Drive) -------------------- */
  function driveFileId_(url) {
    url = String(url || '');
    if (!/drive\.google\.com|docs\.google\.com|googleusercontent\.com\/d\//i.test(url)) return '';
    const m = url.match(/\/file\/d\/([a-zA-Z0-9_-]{20,})/) || url.match(/[?&]id=([a-zA-Z0-9_-]{20,})/) || url.match(/googleusercontent\.com\/d\/([a-zA-Z0-9_-]{20,})/);
    return m ? m[1] : '';
  }
  function normalizeImageUrl_(url) {
    url = String(url || '').trim(); if (!url) return '';
    if (/^data:image\//i.test(url)) return url;
    const id = driveFileId_(url); return id ? 'https://lh3.googleusercontent.com/d/' + id : url;
  }

  /* -------------------- log -------------------- */
  async function logActivity_(actor, action, detail) {
    try { await appendObjectAtomic_(SHEET.LOG, { Timestamp: new Date(), Aktor: String(actor || '').slice(0, 80), Aksi: action, Detail: String(detail || '').slice(0, 500) }); }
    catch (e) { /* jangan gagalkan aksi utama hanya karena log */ }
  }

  /* -------------------- konfigurasi -------------------- */
  async function getConfigMap_() {
    const map = {}; DEFAULT_CONFIG.forEach(r => { map[r[0]] = r[1]; });
    (await cachedObjects_(SHEET.CONFIG)).forEach(o => { const k = String(o.SETTING || '').trim(); if (k) map[k] = String(o.VALUE == null ? '' : o.VALUE); });
    _cfgMemo = map; return map;
  }
  async function ensureConfig_() { if (!_cfgMemo) await getConfigMap_(); return _cfgMemo; }
  function configMap_() { if (_cfgMemo) return _cfgMemo; const m = {}; DEFAULT_CONFIG.forEach(r => { m[r[0]] = r[1]; }); return m; }
  const cfg_ = key => configMap_()[key];
  const cfgNum_ = (key, def) => { const raw = cfg_(key); const n = Number(raw); return isFinite(n) && String(raw).trim() !== '' ? n : def; };
  const cfgBool_ = key => bool_(cfg_(key));
  const normTema_ = v => { v = String(v || '').trim().toUpperCase(); return ['SUTRA', 'KOLAM', 'PITA'].indexOf(v) >= 0 ? v : 'SUTRA'; };
  function getPublicConfig_() {
    const c = configMap_();
    return {
      appName: c.APP_NAME || 'SISTEM UJIAN ONLINE', schoolName: c.SCHOOL_NAME || '', logoUrl: normalizeImageUrl_(c.LOGO_URL || ''),
      finishMessage: c.FINISH_MESSAGE || '', collectDevice: bool_(c.COLLECT_DEVICE_INFO), theme: normTema_(c.TEMA_LATAR),
      glass: String(c.EFEK_KACA || '').toUpperCase() === 'RINGAN' ? 'RINGAN' : 'OPTIK', version: APP_VERSION
    };
  }

  /* -------------------- auth admin -------------------- */
  function hashPassword_(pw, salt) { let h = salt + '|' + pw; for (let i = 0; i < HASH_ITER; i++) h = sha256Hex_(h + '|' + salt); return h; }
  async function ensureAdminPassword_() {
    if (!(await props_.get('ADMIN_HASH'))) {
      const salt = uuid_();
      await props_.set({ ADMIN_SALT: salt, ADMIN_HASH: hashPassword_(DEFAULT_ADMIN_PASSWORD, salt), ADMIN_DEFAULT_PW: 'TRUE' });
    }
  }
  const adminSessionTtl_ = () => Math.max(10, Math.min(360, cfgNum_('ADMIN_SESSION_MINUTES', 120))) * 60;

  async function adminLogin(password) {
    return respond_(async () => {
      await ensureAdminPassword_();
      const fails = Number((await cache_.get('login_fail')) || 0);
      if (fails >= 8) throw new AppError('Terlalu banyak percobaan login gagal. Coba lagi dalam 10 menit.', 'LOCKED');
      const pw = String(password || '');
      if (!pw || pw.length > 200) throw new AppError('Password wajib diisi.', 'VALIDATION');
      const ok = hashPassword_(pw, await props_.get('ADMIN_SALT')) === (await props_.get('ADMIN_HASH'));
      if (!ok) {
        await cache_.put('login_fail', String(fails + 1), 600);
        await sleep(600);
        await logActivity_('ADMIN', 'LOGIN_GAGAL', 'Percobaan ke-' + (fails + 1));
        throw new AppError('Password salah.', 'AUTH_FAIL');
      }
      await cache_.remove('login_fail');
      const token = uuid_().replace(/-/g, '') + randomCode_(16);
      const ttl = adminSessionTtl_();
      await cache_.put('adm_' + token, String(Date.now()), ttl);
      await logActivity_('ADMIN', 'LOGIN', 'Login berhasil');
      return { token, expiresIn: ttl, defaultPassword: (await props_.get('ADMIN_DEFAULT_PW')) === 'TRUE', config: await getPublicConfig_() };
    }, 'admin');
  }
  async function requireAdmin_(token) {
    token = String(token || '');
    if (!/^[A-Za-z0-9]{40,80}$/.test(token)) throw new AppError('Sesi admin berakhir. Silakan login kembali.', 'AUTH');
    const v = await cache_.get('adm_' + token);
    if (!v) throw new AppError('Sesi admin berakhir. Silakan login kembali.', 'AUTH');
    if (Date.now() - Number(v) > 60000) await cache_.put('adm_' + token, String(Date.now()), adminSessionTtl_());
    return true;
  }
  const adminApi_ = (token, fn) => respond_(async () => { await requireAdmin_(token); return fn(); }, 'admin');
  async function adminLogout(token) { return respond_(async () => { await cache_.remove('adm_' + String(token || '')); await logActivity_('ADMIN', 'LOGOUT', 'Logout'); return true; }, 'admin'); }
  async function checkAdmin(token) { return adminApi_(token, async () => ({ ok: true, defaultPassword: (await props_.get('ADMIN_DEFAULT_PW')) === 'TRUE', config: await getPublicConfig_() })); }
  async function changeAdminPassword(token, oldPw, newPw) {
    return adminApi_(token, async () => {
      if (hashPassword_(String(oldPw || ''), await props_.get('ADMIN_SALT')) !== (await props_.get('ADMIN_HASH'))) throw new AppError('Password lama salah.', 'VALIDATION');
      newPw = String(newPw || '');
      if (newPw.length < 8) throw new AppError('Password baru minimal 8 karakter.', 'VALIDATION');
      if (!/[A-Za-z]/.test(newPw) || !/\d/.test(newPw)) throw new AppError('Password baru harus mengandung huruf dan angka.', 'VALIDATION');
      const salt = uuid_();
      await props_.set({ ADMIN_SALT: salt, ADMIN_HASH: hashPassword_(newPw, salt), ADMIN_DEFAULT_PW: 'FALSE' });
      await logActivity_('ADMIN', 'UBAH_PASSWORD', 'Password admin diubah');
      return true;
    });
  }

  /* -------------------- respond & student config -------------------- */
  async function respond_(fn, audience) {
    try { await ensureConfig_(); return { ok: true, data: toClient_(await fn()) }; }
    catch (e) {
      if (e && e.name === 'AppError') return { ok: false, code: e.code, msg: e.message };
      try { await logActivity_('SYSTEM', 'ERROR', String(e && e.message ? e.message : e).slice(0, 400)); } catch (ig) { /* noop */ }
      return { ok: false, code: 'SERVER', msg: audience === 'admin' ? MSG_ADMIN_ERR : MSG_STUDENT_ERR };
    }
  }
  const getAppConfig = () => respond_(() => getPublicConfig_(), 'student');
  const ping = () => respond_(async () => ({ pong: true, version: APP_VERSION, time: Date.now() }), 'student');

  /* -------------------- bahan untuk modul fitur (dibuka lewat __ctx) -------------------- */
  const ctx = {
    env, SHEET, SCHEMA, SESSION_STATUS, FINAL_STATUSES, STATUS_LABEL, EDITABLE_CONFIG, VERSIONED_TABLES,
    GRACE_MS, PAUSE_MIN_MS, AUTO_RESUME_MIN_MS, SEEN_DB_EVERY_S, APP_VERSION,
    AppError, sleep, toClient_, bool_, str_, num_, round2_, normName_, cleanStudentName_, parseIds_, idsMatch_,
    toMs_, fmt_, parseLocalDate_, sha256Hex_, uuid_, randomCode_, genSessionId_, hash32_, mulberry32_, shuffle_,
    sb_, readObjects_, readColumns_, readLast_, findObj_, readRowObj_, readCells_, findRows_, findRow_,
    appendObjects_, appendObjectAtomic_, updateRow_, setCell_, updateRowUnlessIn_, deleteWhere_, inFilter_,
    deleteWhereIn_, updateWhereIn_, deleteRow_, nextSeqId_, bumpMemo_, cachedObjects_,
    props_, cache_, kvGet_, kvSet_, withLock_, normalizeImageUrl_, driveFileId_, logActivity_,
    getConfigMap_, configMap_, ensureConfig_, cfg_, cfgNum_, cfgBool_, normTema_, getPublicConfig_,
    hashPassword_, requireAdmin_, adminApi_, respond_,
    clearMemo_, cacheGetJSON_, cachePutJSON_, cacheDel_, seedSalt_,
    DEFAULT_CONFIG
  };

  /* -------------------- tabel dispatch -------------------- */
  const DISPATCH = {
    ping, getAppConfig, adminLogin, adminLogout, checkAdmin, changeAdminPassword
  };
  // modul fitur didaftarkan belakangan lewat registerFeatures(ctx) → menambah ke DISPATCH
  function register(map) { Object.assign(DISPATCH, map); }

  async function dispatch(fn, args) {
    const h = DISPATCH[fn];
    if (typeof h !== 'function') return { ok: false, code: 'UNKNOWN_FN', msg: 'Fungsi tidak dikenal: ' + fn };
    return h.apply(null, Array.isArray(args) ? args : []);
  }

  async function gc() { try { await sb_('post', 'rpc/app_kv_gc', { body: {} }); } catch (e) { /* abaikan */ } }

  return { dispatch, register, ctx, gc, DISPATCH };
}

/**
 * features.mjs — Port modul fitur Apps Script ke Edge Function.
 * registerAll(api) mendefinisikan semua fungsi (berbagi scope seperti di Apps Script)
 * lalu mendaftarkannya ke tabel dispatch. Dipanggil sekali per permintaan setelah makeApi().
 *
 * Semua pemanggilan database bersifat async (await). Akses konfigurasi (cfg_) sinkron
 * karena sudah dimuat di awal tiap permintaan oleh respond_.
 */
export function registerAll(api) {
  const c = api.ctx;
  const {
    SHEET, FINAL_STATUSES, STATUS_LABEL, EDITABLE_CONFIG, DEFAULT_CONFIG, SESSION_STATUS,
    GRACE_MS, PAUSE_MIN_MS, AUTO_RESUME_MIN_MS, SEEN_DB_EVERY_S, APP_VERSION,
    AppError, bool_, str_, num_, round2_, normName_, cleanStudentName_, parseIds_, idsMatch_,
    toMs_, fmt_, parseLocalDate_, randomCode_, genSessionId_, hash32_, mulberry32_, shuffle_,
    readObjects_, readColumns_, readLast_, findObj_, readRowObj_, readCells_, findRows_, findRow_,
    appendObjects_, appendObjectAtomic_, updateRow_, setCell_, updateRowUnlessIn_, deleteWhere_,
    deleteWhereIn_, updateWhereIn_, deleteRow_, nextSeqId_, bumpMemo_, cachedObjects_, clearMemo_,
    props_, kvGet_, kvSet_, sha256Hex_, withLock_, normalizeImageUrl_, driveFileId_, logActivity_,
    getConfigMap_, configMap_, cfg_, cfgNum_, cfgBool_, normTema_, getPublicConfig_,
    adminApi_, respond_, cacheGetJSON_, cachePutJSON_, cacheDel_, seedSalt_, env
  } = c;

  /* ============================================================ QuestionBank */
  const OPTION_KEYS = ['A', 'B', 'C', 'D', 'E'];
  function questionTypes_() {
    return {
      PG: { code: 'PG', label: 'Pilihan Ganda', keys: OPTION_KEYS, minOptions: 2, shuffle: true, requiresImage: false },
      PG_GAMBAR: { code: 'PG_GAMBAR', label: 'Pilihan Ganda Bergambar', keys: OPTION_KEYS, minOptions: 2, shuffle: true, requiresImage: true },
      BS: { code: 'BS', label: 'Benar/Salah', keys: ['A', 'B'], minOptions: 2, shuffle: false, requiresImage: false, fixed: ['Benar', 'Salah'] }
    };
  }
  function normalizeType_(t) {
    const s = String(t || '').trim().toUpperCase().replace(/\s+/g, ' ');
    if (!s || s === 'PG' || s === 'PILIHAN GANDA') return 'PG';
    if (/BERGAMBAR|GAMBAR|PG_GAMBAR|PG GAMBAR/.test(s)) return 'PG_GAMBAR';
    if (/^(BS|B\/S|BENAR\/SALAH|BENAR SALAH|BENAR-SALAH|TRUE\/FALSE)$/.test(s)) return 'BS';
    return '';
  }
  function typeLabel_(code) { const t = questionTypes_()[code]; return t ? t.label : code; }
  function optionKeys_(q) { const t = questionTypes_()[q.type] || questionTypes_().PG; return t.keys.filter(k => String(q[k] || '').trim() !== ''); }
  function parseKategori_(v) { return String(v || '').split(/[,;]/).map(s => s.trim().toUpperCase()).filter(Boolean); }
  function compactQuestion_(o) {
    const type = normalizeType_(o.Tipe_Soal) || 'PG';
    const q = {
      id: String(o.Soal_ID), mapelId: String(o.Mapel_ID), kelasIds: parseIds_(o.Kelas_ID),
      kat: str_(o.Kategori), type, text: str_(o.Pertanyaan), img: normalizeImageUrl_(o.Gambar_URL),
      ans: str_(o.Jawaban_Benar).toUpperCase(), bobot: num_(o.Bobot, 1) > 0 ? num_(o.Bobot, 1) : 1,
      bahas: str_(o.Pembahasan), status: str_(o.Status || 'AKTIF').toUpperCase()
    };
    OPTION_KEYS.forEach(k => { q[k] = str_(o['Pilihan_' + k]); });
    if (type === 'BS') { q.A = q.A || 'Benar'; q.B = q.B || 'Salah'; q.C = q.D = q.E = ''; }
    return q;
  }
  async function bankAll_(mapelId) {
    return (await readObjects_(SHEET.BANK)).filter(o => String(o.Mapel_ID) === String(mapelId) && o.Soal_ID !== '').map(compactQuestion_);
  }
  async function bankForExam_(ex, kelasId) {
    return (await bankAll_(ex.mapelId)).filter(q => q.status === 'AKTIF' && idsMatch_(q.kelasIds, kelasId) &&
      (!ex.kategori.length || ex.kategori.indexOf(q.kat.toUpperCase()) >= 0)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  async function refMaps_() {
    const mapel = await cachedObjects_(SHEET.MAPEL);
    const kelas = await cachedObjects_(SHEET.KELAS);
    const r = { mapel, kelas, mapelById: {}, kelasById: {}, mapelByName: {}, kelasByName: {} };
    mapel.forEach(m => { r.mapelById[m.Mapel_ID] = m; r.mapelByName[normName_(m.Nama_Mapel)] = m; if (m.Kode_Mapel) r.mapelByName[normName_(m.Kode_Mapel)] = m; });
    kelas.forEach(k => { r.kelasById[k.Kelas_ID] = k; r.kelasByName[normName_(k.Nama_Kelas)] = k; });
    return r;
  }
  async function filterBank_(query, kategoriSet) {
    query = query || {};
    const q = str_(query.q).toLowerCase();
    let list = (await readObjects_(SHEET.BANK)).filter(o => o.Soal_ID !== '').map(o => { const cq = compactQuestion_(o); if (kategoriSet && cq.kat) kategoriSet[cq.kat] = true; return cq; });
    if (query.mapelId) list = list.filter(x => x.mapelId === query.mapelId);
    if (query.kelasId) list = list.filter(x => idsMatch_(x.kelasIds, query.kelasId));
    if (query.kategori) list = list.filter(x => x.kat.toLowerCase() === String(query.kategori).toLowerCase());
    if (query.status) list = list.filter(x => x.status === String(query.status).toUpperCase());
    if (query.type) list = list.filter(x => x.type === query.type);
    if (q) list = list.filter(x => (x.id + ' ' + x.text + ' ' + x.kat + ' ' + OPTION_KEYS.map(k => x[k]).join(' ')).toLowerCase().indexOf(q) >= 0);
    list.sort((a, b) => a.id < b.id ? 1 : -1);
    return list;
  }
  function validateQuestionData_(d, refs) {
    const errors = [];
    const type = normalizeType_(d.Tipe_Soal);
    if (!type) errors.push('Tipe soal tidak dikenal (gunakan: Pilihan Ganda, Pilihan Ganda Bergambar, Benar/Salah).');
    const t = questionTypes_()[type] || questionTypes_().PG;
    if (!refs.mapelById[d.Mapel_ID]) errors.push('Mata pelajaran tidak ditemukan.');
    const text = str_(d.Pertanyaan, 5000);
    if (!text) errors.push('Pertanyaan kosong.');
    const img = normalizeImageUrl_(d.Gambar_URL);
    if (img && !/^(https:\/\/|data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,)/i.test(img)) errors.push('URL gambar harus diawali https://');
    if (t.requiresImage && !img) errors.push('Soal bergambar wajib memiliki Gambar_URL.');
    const opts = {};
    OPTION_KEYS.forEach(k => { opts[k] = str_(d['Pilihan_' + k], 1000); });
    if (type === 'BS') { opts.A = opts.A || 'Benar'; opts.B = opts.B || 'Salah'; opts.C = opts.D = opts.E = ''; }
    else {
      let lastFilled = -1;
      OPTION_KEYS.forEach((k, i) => { if (opts[k]) lastFilled = i; });
      if (lastFilled < t.minOptions - 1) errors.push('Minimal ' + t.minOptions + ' pilihan jawaban harus diisi.');
      for (let i = 0; i < lastFilled; i++) if (!opts[OPTION_KEYS[i]]) errors.push('Pilihan ' + OPTION_KEYS[i] + ' kosong.');
      const filled = OPTION_KEYS.filter(k => opts[k]).map(k => opts[k].toLowerCase());
      if (new Set(filled).size !== filled.length) errors.push('Ada pilihan jawaban yang sama persis.');
    }
    let ans = str_(d.Jawaban_Benar).toUpperCase();
    if (type === 'BS') {
      if (/^(BENAR|TRUE|T|A|YA)$/.test(ans)) ans = 'A'; else if (/^(SALAH|FALSE|F|S|B|TIDAK)$/.test(ans)) ans = 'B'; else ans = '';
      if (!ans) errors.push('Jawaban benar untuk soal Benar/Salah harus "Benar" atau "Salah".');
    } else if (!/^[A-E]$/.test(ans) || !opts[ans]) errors.push('Jawaban benar tidak valid' + (ans ? ' (pilihan ' + ans + ' kosong/tidak ada)' : '') + '.');
    let bobot = num_(d.Bobot, 1);
    if (!(bobot > 0) || bobot > 100) { errors.push('Bobot harus angka 0–100.'); bobot = 1; }
    const kelasIds = d._kelasIds || parseIds_(d.Kelas_ID);
    if (kelasIds.indexOf('ALL') < 0) kelasIds.forEach(id => { if (!refs.kelasById[id]) errors.push('Kelas ' + id + ' tidak ditemukan.'); });
    const status = /^(NONAKTIF|TIDAK AKTIF|OFF|FALSE)$/i.test(str_(d.Status)) ? 'NONAKTIF' : 'AKTIF';
    return {
      errors,
      data: {
        Mapel_ID: d.Mapel_ID, Kelas_ID: kelasIds.indexOf('ALL') >= 0 ? 'ALL' : kelasIds.join(','),
        Kategori: str_(d.Kategori, 100), Tipe_Soal: typeLabel_(type || 'PG'), Pertanyaan: text,
        Gambar_URL: img, Pilihan_A: opts.A, Pilihan_B: opts.B, Pilihan_C: opts.C, Pilihan_D: opts.D, Pilihan_E: opts.E,
        Jawaban_Benar: ans, Bobot: bobot, Pembahasan: str_(d.Pembahasan, 3000), Status: status
      }
    };
  }
  const BULK_MAX = 5000;
  async function bulkTargets_(sel) {
    sel = sel || {};
    if (sel.all) {
      const ids = (await filterBank_(sel.filter || {})).map(x => x.id);
      if (sel.expect != null && Number(sel.expect) !== ids.length) throw new AppError('Jumlah soal sudah berubah (' + ids.length + ' soal, sebelumnya ' + sel.expect + '). Muat ulang daftar lalu ulangi.', 'CONFLICT');
      return ids;
    }
    const want = {};
    (Array.isArray(sel.ids) ? sel.ids : []).slice(0, BULK_MAX).forEach(id => { id = str_(id); if (id) want[id] = true; });
    const all = {};
    (await readColumns_(SHEET.BANK, ['Soal_ID'])).forEach(r => { all[String(r.Soal_ID)] = true; });
    return Object.keys(want).filter(id => all[id]);
  }
  async function activeSessionsQuestions_() {
    return (await readColumns_(SHEET.PESERTA, ['Nama_Siswa', 'Kelas', 'Assigned_Questions'], 'status=not.in.(' + FINAL_STATUSES.join(',') + ')')).map(r => {
      const ids = {};
      safeJson_(r.Assigned_Questions, []).forEach(x => { if (x && x[0]) ids[String(x[0])] = true; });
      return { nama: String(r.Nama_Siswa || '') + (r.Kelas ? ' (' + r.Kelas + ')' : ''), ids };
    });
  }
  const getQuestionBank = (token, query) => adminApi_(token, async () => {
    query = query || {};
    const page = Math.max(1, num_(query.page, 1));
    const size = Math.min(100, Math.max(5, num_(query.pageSize, 20)));
    const kategoriSet = {};
    const list = await filterBank_(query, kategoriSet);
    const total = list.length;
    const items = list.slice((page - 1) * size, page * size).map(x => Object.assign({}, x, { typeLabel: typeLabel_(x.type) }));
    return { items, total, page, pageSize: size, pages: Math.max(1, Math.ceil(total / size)), kategori: Object.keys(kategoriSet).sort() };
  });
  const saveQuestion = (token, d) => adminApi_(token, async () => {
    d = d || {};
    const refs = await refMaps_();
    const v = validateQuestionData_(d, refs);
    if (v.errors.length) throw new AppError(v.errors.join(' '), 'VALIDATION');
    return withLock_(async () => {
      const now = new Date();
      if (d.Soal_ID) {
        const row = await findRow_(SHEET.BANK, 'Soal_ID', d.Soal_ID);
        if (!row) throw new AppError('Soal tidak ditemukan.', 'NOT_FOUND');
        await updateRow_(SHEET.BANK, row, Object.assign({}, v.data, { Updated_At: now }));
        await logActivity_('ADMIN', 'EDIT_SOAL', d.Soal_ID);
        return { id: d.Soal_ID };
      }
      const id = (await nextSeqId_(SHEET.BANK, 'Soal_ID', 'SOAL', 5))();
      await appendObjects_(SHEET.BANK, [Object.assign({ Soal_ID: id, Created_At: now, Updated_At: now }, v.data)]);
      await logActivity_('ADMIN', 'TAMBAH_SOAL', id);
      return { id };
    });
  });
  const deleteQuestion = (token, id) => adminApi_(token, () => withLock_(async () => {
    const row = await findRow_(SHEET.BANK, 'Soal_ID', id);
    if (!row) throw new AppError('Soal tidak ditemukan.', 'NOT_FOUND');
    await deleteRow_(SHEET.BANK, row);
    await logActivity_('ADMIN', 'HAPUS_SOAL', id);
    return true;
  }));
  const deleteQuestions = (token, sel) => adminApi_(token, () => withLock_(async () => {
    const ids = await bulkTargets_(sel);
    if (!ids.length) throw new AppError('Tidak ada soal yang dipilih.', 'VALIDATION');
    const active = await activeSessionsQuestions_();
    const inUse = {};
    active.forEach(a => Object.keys(a.ids).forEach(id => { inUse[id] = true; }));
    const busy = ids.filter(id => inUse[id]);
    const del = ids.filter(id => !inUse[id]);
    await deleteWhereIn_(SHEET.BANK, 'Soal_ID', del);
    if (del.length) await logActivity_('ADMIN', 'HAPUS_SOAL_MASSAL', del.length + ' soal' + (sel && sel.all ? ' (semua sesuai filter)' : '') + ': ' + del.slice(0, 20).join(', ') + (del.length > 20 ? ', …' : ''));
    const busySet = {}; busy.forEach(id => { busySet[id] = true; });
    const who = active.filter(a => Object.keys(a.ids).some(id => busySet[id])).map(a => a.nama);
    return { deleted: del.length, skipped: busy.length, skippedIds: busy.slice(0, 50), students: who.length, studentNames: who.slice(0, 8) };
  }, 25000));
  const setQuestionsStatus = (token, sel, status) => adminApi_(token, () => withLock_(async () => {
    const st = String(status).toUpperCase() === 'AKTIF' ? 'AKTIF' : 'NONAKTIF';
    const ids = await bulkTargets_(sel);
    if (!ids.length) throw new AppError('Tidak ada soal yang dipilih.', 'VALIDATION');
    await updateWhereIn_(SHEET.BANK, 'Soal_ID', ids, { Status: st, Updated_At: new Date() });
    await logActivity_('ADMIN', 'STATUS_SOAL_MASSAL', ids.length + ' soal → ' + st);
    return { updated: ids.length, status: st };
  }, 25000));
  const setQuestionsKelas = (token, sel, mode, kelasIds) => adminApi_(token, () => withLock_(async () => {
    mode = String(mode || '').toUpperCase();
    if (['ADD', 'SET', 'REMOVE'].indexOf(mode) < 0) throw new AppError('Pilihan ubah kelas tidak dikenal.', 'VALIDATION');
    const refs = await refMaps_();
    let pick = [];
    (Array.isArray(kelasIds) ? kelasIds : String(kelasIds == null ? '' : kelasIds).split(/[,;]/)).forEach(id => {
      id = String(id == null ? '' : id).trim();
      if (/^(all|semua)$/i.test(id)) id = 'ALL';
      if (id && pick.indexOf(id) < 0) pick.push(id);
    });
    if (!pick.length) throw new AppError('Pilih minimal satu kelas.', 'VALIDATION');
    const all = pick.indexOf('ALL') >= 0;
    if (all && mode === 'REMOVE') throw new AppError('Pilih kelas tertentu yang ingin dilepas.', 'VALIDATION');
    if (all) pick = ['ALL'];
    pick.forEach(id => { if (id !== 'ALL' && !refs.kelasById[id]) throw new AppError('Kelas ' + id + ' tidak ditemukan.', 'VALIDATION'); });
    const ids = await bulkTargets_(sel);
    if (!ids.length) throw new AppError('Tidak ada soal yang dipilih.', 'VALIDATION');
    const want = {}; ids.forEach(id => { want[id] = true; });
    const order = refs.kelas.map(k => String(k.Kelas_ID));
    const sortIds = list => list.slice().sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const canon = list => list.indexOf('ALL') >= 0 ? 'ALL' : sortIds(list.filter((k, i) => list.indexOf(k) === i)).join(',');
    const groups = {}, skippedIds = []; let unchanged = 0;
    (await readColumns_(SHEET.BANK, ['Soal_ID', 'Kelas_ID'])).forEach(r => {
      const id = String(r.Soal_ID);
      if (!want[id]) return;
      const cur = parseIds_(r.Kelas_ID);
      let next;
      if (mode === 'SET') next = pick.slice();
      else if (mode === 'ADD') next = cur.indexOf('ALL') >= 0 || all ? ['ALL'] : cur.concat(pick.filter(k => cur.indexOf(k) < 0));
      else { const base = cur.indexOf('ALL') >= 0 ? order.slice() : cur; next = base.filter(k => pick.indexOf(k) < 0); if (!next.length) { skippedIds.push(id); return; } }
      const v = canon(next);
      if (v === canon(cur)) { unchanged++; return; }
      (groups[v] = groups[v] || []).push(id);
    });
    const now = new Date(); let updated = 0;
    for (const v of Object.keys(groups)) updated += await updateWhereIn_(SHEET.BANK, 'Soal_ID', groups[v], { Kelas_ID: v, Updated_At: now });
    const names = all ? 'Semua kelas' : pick.map(id => refs.kelasById[id].Nama_Kelas).join(', ');
    if (updated) await logActivity_('ADMIN', 'KELAS_SOAL_MASSAL', updated + ' soal ' + ({ ADD: 'ditambahkan ke', SET: 'dipindahkan ke', REMOVE: 'dilepas dari' })[mode] + ' ' + names);
    return { updated, unchanged, skipped: skippedIds.length, skippedIds: skippedIds.slice(0, 50), mode, kelas: names };
  }, 25000));
  const setQuestionStatus = (token, id, status) => adminApi_(token, async () => {
    const row = await findRow_(SHEET.BANK, 'Soal_ID', id);
    if (!row) throw new AppError('Soal tidak ditemukan.', 'NOT_FOUND');
    const st = String(status).toUpperCase() === 'AKTIF' ? 'AKTIF' : 'NONAKTIF';
    await updateRow_(SHEET.BANK, row, { Status: st, Updated_At: new Date() });
    await logActivity_('ADMIN', 'STATUS_SOAL', id + ' → ' + st);
    return { id, status: st };
  });
  const getBankCount = (token, mapelId, kelasIds, kategori) => adminApi_(token, async () => {
    const kat = parseKategori_(kategori);
    const ids = Array.isArray(kelasIds) ? kelasIds : parseIds_(kelasIds);
    return (await bankAll_(mapelId)).filter(q => q.status === 'AKTIF' &&
      (ids.indexOf('ALL') >= 0 || q.kelasIds.indexOf('ALL') >= 0 || ids.some(id => q.kelasIds.indexOf(id) >= 0)) &&
      (!kat.length || kat.indexOf(q.kat.toUpperCase()) >= 0)).length;
  });

  /* ---------- Upload gambar soal → Supabase Storage (bucket publik) ---------- */
  const IMG_BUCKET = 'bank-soal';
  const IMG_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  const IMG_MAX_BYTES = 2 * 1024 * 1024;
  const uploadImage = (token, file) => adminApi_(token, async () => {
    file = file || {};
    const mime = String(file.mimeType || '').toLowerCase();
    if (!IMG_TYPES[mime]) throw new AppError('Format gambar harus PNG, JPG, GIF, atau WEBP.', 'VALIDATION');
    const b64 = String(file.base64 || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (!b64) throw new AppError('File gambar kosong.', 'VALIDATION');
    let bytes;
    try { const bin = atob(b64); bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); }
    catch (e) { throw new AppError('Data gambar tidak valid.', 'VALIDATION'); }
    if (!bytes.length) throw new AppError('File gambar kosong.', 'VALIDATION');
    if (bytes.length > IMG_MAX_BYTES) throw new AppError('Ukuran gambar maksimal 2 MB.', 'VALIDATION');
    // Nama file asli sengaja tidak dipakai: URL gambar terlihat siswa dan bisa membocorkan petunjuk jawaban.
    const path = Date.now() + '-' + randomCode_(10) + '.' + IMG_TYPES[mime];
    const base = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
    const key = env.SUPABASE_SERVICE_ROLE_KEY;
    const res = await fetch(base + '/storage/v1/object/' + IMG_BUCKET + '/' + encodeURIComponent(path), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, apikey: key, 'Content-Type': mime, 'x-upsert': 'true', 'cache-control': 'public, max-age=31536000' },
      body: bytes
    });
    if (!(res.status >= 200 && res.status < 300)) {
      let msg = ''; try { msg = (await res.text()).slice(0, 200); } catch (e) { /* abaikan */ }
      if (/Bucket not found/i.test(msg)) throw new AppError('Bucket penyimpanan "' + IMG_BUCKET + '" belum dibuat di Supabase.', 'STORAGE');
      throw new AppError('Gagal menyimpan gambar ke penyimpanan (' + res.status + ').', 'STORAGE');
    }
    await logActivity_('ADMIN', 'UPLOAD_GAMBAR', path);
    return { url: base + '/storage/v1/object/public/' + IMG_BUCKET + '/' + path, path: path };
  });

  /* ============================================================ Exam engine */
  function normTampilan_(v) {
    const s = String(v || '').trim().toUpperCase();
    if (/^(TIDAK|SEMBUNYI|HIDE|NONE|OFF)/.test(s)) return 'TIDAK';
    if (/^(LENGKAP|PEMBAHASAN|FULL)/.test(s)) return 'LENGKAP';
    return 'NILAI';
  }
  function examFromObj_(o) {
    const mode = String(o.Mode || cfg_('DEFAULT_MODE') || 'UJIAN').trim().toUpperCase() === 'LATIHAN' ? 'LATIHAN' : 'UJIAN';
    return {
      id: String(o.Ujian_ID), nama: str_(o.Nama_Ujian), mapelId: String(o.Mapel_ID), kelasIds: parseIds_(o.Kelas_ID),
      jumlah: Math.max(1, num_(o.Jumlah_Soal, cfgNum_('DEFAULT_QUESTION_COUNT', 20))),
      durasi: Math.max(1, num_(o.Durasi_Menit, cfgNum_('DEFAULT_DURATION', 60))),
      acakSoal: o.Acak_Soal === '' || o.Acak_Soal == null ? cfgBool_('DEFAULT_ACAK_SOAL') : bool_(o.Acak_Soal),
      acakPilihan: o.Acak_Pilihan === '' || o.Acak_Pilihan == null ? cfgBool_('DEFAULT_ACAK_PILIHAN') : bool_(o.Acak_Pilihan),
      status: str_(o.Status || 'AKTIF').toUpperCase(), mulai: toMs_(o.Tanggal_Mulai), selesai: toMs_(o.Tanggal_Selesai),
      createdAt: toMs_(o.Created_At), mode, tampilan: normTampilan_(o.Tampilan_Hasil || cfg_('DEFAULT_TAMPILAN_HASIL')),
      izinkanUlang: bool_(o.Izinkan_Ulang), maxPelanggaran: Math.max(1, num_(o.Max_Pelanggaran, cfgNum_('MAX_VIOLATIONS', 3))),
      autoStop: o.Auto_Stop === '' || o.Auto_Stop == null ? cfgBool_('AUTO_STOP_ON_MAX') : bool_(o.Auto_Stop), kategori: parseKategori_(o.Kategori)
    };
  }
  async function allExams_() { return (await cachedObjects_(SHEET.UJIAN)).filter(o => o.Ujian_ID !== '').map(examFromObj_); }
  async function examById_(id) { const o = (await cachedObjects_(SHEET.UJIAN)).find(x => String(x.Ujian_ID) === String(id)); return o ? examFromObj_(o) : null; }
  function isExamOpen_(ex, now) { return ex.status === 'AKTIF' && (!ex.mulai || now >= ex.mulai) && (!ex.selesai || now <= ex.selesai); }
  async function activeMapel_() { return (await cachedObjects_(SHEET.MAPEL)).filter(m => String(m.Status || 'AKTIF').toUpperCase() === 'AKTIF'); }
  async function activeKelas_() { return (await cachedObjects_(SHEET.KELAS)).filter(k => String(k.Status || 'AKTIF').toUpperCase() === 'AKTIF'); }
  const publicExam_ = ex => ({ id: ex.id, nama: ex.nama, mapelId: ex.mapelId, kelasIds: ex.kelasIds, jumlah: ex.jumlah, durasi: ex.durasi, mode: ex.mode });
  async function buildStudentBootstrap_() {
    const now = Date.now();
    // Baca tabel-tabel referensi secara paralel (bukan berurutan) agar loading cepat.
    const [allEx, kelasRows, mapelRows, siswaRows] = await Promise.all([
      allExams_(), activeKelas_(), activeMapel_(), rosterAll_()
    ]);
    const exams = allEx.filter(ex => isExamOpen_(ex, now));
    const mapelIds = {}; exams.forEach(ex => { mapelIds[ex.mapelId] = true; });
    const classes = kelasRows.map(k => ({ id: k.Kelas_ID, nama: k.Nama_Kelas }));
    const usedSet = {}; classes.forEach(k => { if (exams.some(ex => idsMatch_(ex.kelasIds, k.id))) usedSet[k.id] = true; });
    const students = {};
    siswaRows.forEach(s => {
      if (!usedSet[s.Kelas_ID] || !isActive_(s)) return;
      (students[s.Kelas_ID] = students[s.Kelas_ID] || []).push([String(s.Siswa_ID), String(s.Nama_Siswa)]);
    });
    Object.keys(students).forEach(k => students[k].sort((a, b) => a[1].localeCompare(b[1], 'id', { sensitivity: 'base' })));
    return {
      config: getPublicConfig_(),
      subjects: mapelRows.filter(m => mapelIds[m.Mapel_ID]).map(m => ({ id: m.Mapel_ID, nama: m.Nama_Mapel })),
      classes, exams: exams.map(publicExam_), students, serverNow: now
    };
  }
  const getStudentBootstrap = () => respond_(() => buildStudentBootstrap_(), 'student');
  const getSubjects = () => respond_(async () => (await activeMapel_()).map(m => ({ id: m.Mapel_ID, nama: m.Nama_Mapel, kode: m.Kode_Mapel })), 'student');
  const getClasses = () => respond_(async () => (await activeKelas_()).map(k => ({ id: k.Kelas_ID, nama: k.Nama_Kelas, jurusan: k.Jurusan, tingkat: k.Tingkat })), 'student');
  const getActiveExams = (mapelId, kelasId) => respond_(async () => {
    const now = Date.now();
    return (await allExams_()).filter(ex => isExamOpen_(ex, now) && (!mapelId || ex.mapelId === mapelId) && (!kelasId || idsMatch_(ex.kelasIds, kelasId))).map(publicExam_);
  }, 'student');

  function safeJson_(v, def) { if (v === '' || v == null) return def; try { return JSON.parse(String(v)); } catch (e) { return def; } }
  function sessionFromObj_(o) {
    return {
      sid: String(o.Session_ID), row: o._row, ujianId: String(o.Ujian_ID), nama: String(o.Nama_Siswa), kelas: String(o.Kelas),
      kelasId: String(o.Kelas_ID), mapel: String(o.Mapel), mapelId: String(o.Mapel_ID),
      start: toMs_(o.Start_Time), end: toMs_(o.End_Time), deadline: toMs_(o.Deadline), status: String(o.Status || 'STARTED'),
      vc: num_(o.Violation_Count, 0), assigned: safeJson_(o.Assigned_Questions, []), answers: safeJson_(o.Answers_JSON, {}),
      score: num_(o.Score, 0), correct: num_(o.Correct, 0), wrong: num_(o.Wrong, 0), unanswered: num_(o.Unanswered, 0), total: num_(o.Total_Soal, 0),
      lastSeen: toMs_(o.Last_Seen), pausedMs: num_(o.Paused_Ms, 0), pauseCount: num_(o.Pause_Count, 0), cs: safeJson_(o.Client_State, null)
    };
  }
  function cleanClientState_(cs, s) {
    if (!cs || typeof cs !== 'object') return null;
    const n = (s.assigned || []).length; const ids = {};
    (s.assigned || []).forEach(a => { ids[String(a[0])] = true; });
    const i = Math.floor(num_(cs.i, 0));
    const f = Array.isArray(cs.f) ? cs.f.map(String).filter(x => ids[x]).slice(0, 300) : [];
    return { i: Math.max(0, Math.min(Math.max(0, n - 1), i)), f };
  }
  function isFinal_(st) { return FINAL_STATUSES.indexOf(st) >= 0; }
  function mergePause_(s, o) {
    if (!o) return s;
    const d = toMs_(o.deadline); if (d > (s.deadline || 0)) s.deadline = d;
    s.pausedMs = Math.max(s.pausedMs || 0, num_(o.pausedMs, 0));
    s.pauseCount = Math.max(s.pauseCount || 0, num_(o.pauseCount, 0));
    return s;
  }
  async function cacheSession_(s) {
    const old = await cacheGetJSON_('S_' + s.sid);
    if (old && isFinal_(old.status) && !isFinal_(s.status)) { Object.assign(s, old); return; }
    mergePause_(s, old);
    await cachePutJSON_('S_' + s.sid, s, 21600);
  }
  async function patchLive_(s, patch) {
    if (await updateRowUnlessIn_(SHEET.PESERTA, s.row, patch, 'Status', FINAL_STATUSES)) return true;
    const o = await readRowObj_(SHEET.PESERTA, s.row);
    if (String(o.Session_ID) !== s.sid) throw new AppError('Sesi ujian tidak ditemukan.', 'NO_SESSION');
    Object.assign(s, sessionFromObj_(o));
    await cachePutJSON_('S_' + s.sid, s, 21600);
    return false;
  }
  async function freshPause_(s) { return mergePause_(s, await cacheGetJSON_('S_' + s.sid)); }
  function validSid_(sid) {
    sid = String(sid || '').trim().toUpperCase();
    if (!/^EXAM-\d{8}-[A-Z0-9]{6}$/.test(sid)) throw new AppError('Sesi ujian tidak valid.', 'BAD_SESSION');
    return sid;
  }
  async function loadSession_(sid) {
    sid = validSid_(sid);
    let s = await cacheGetJSON_('S_' + sid);
    if (s) return s;
    const o = await findObj_(SHEET.PESERTA, 'Session_ID', sid);
    if (!o) throw new AppError('Sesi ujian tidak ditemukan.', 'NO_SESSION');
    s = sessionFromObj_(o);
    await cacheSession_(s);
    return s;
  }
  /* ---------- Integritas ujian: satu sesi = satu perangkat ----------
     Browser siswa membawa kunci acak (dk). Hash-nya diikat ke sesi saat ujian dimulai (app_kv DEV_<sid>).
     Pindah perangkat hanya bisa setelah pengawas membuka izin dari menu Peserta. */
  const DEV_TTL_MS = 30 * 86400000;
  const deviceLockOn_ = () => cfgBool_('KUNCI_PERANGKAT');
  function deviceHash_() { const k = String(env.DEVICE_KEY || ''); return /^[A-Za-z0-9-]{20,64}$/.test(k) ? sha256Hex_('dev|' + k).slice(0, 32) : ''; }
  async function deviceRec_(sid) { return safeJson_(await kvGet_('DEV_' + sid), null); }
  const bindDevice_ = (sid, h, prev) => kvSet_('DEV_' + sid, JSON.stringify({ h, open: 0, prev: prev || '' }), Date.now() + DEV_TTL_MS);
  async function flag_(s, type, detail, everySec) {
    try {
      const k = 'flag_' + s.sid + '_' + type;
      if (everySec) { if (await c.cache_.get(k)) return; await c.cache_.put(k, '1', everySec); }
      const vt = VIOLATION_TYPES[type];
      await appendObjectAtomic_(SHEET.PELANGGARAN, { Violation_ID: 'V-' + Date.now().toString(36).toUpperCase() + '-' + randomCode_(3), Session_ID: s.sid, Nama_Siswa: s.nama, Jenis_Pelanggaran: type, Timestamp: new Date(), Detail: vt.label + (detail ? ' — ' + detail : ''), Severity: vt.severity });
    } catch (e) { /* pencatatan tidak boleh menggagalkan ujian */ }
  }
  async function checkDevice_(s) {
    if (!deviceLockOn_()) return;
    const rec = await deviceRec_(s.sid);
    if (!rec || !rec.h) return;                       // sesi latihan / dibuat sebelum fitur ini ada
    const h = deviceHash_();
    if (h && h === rec.h) return;
    if (h && num_(rec.open, 0) > Date.now()) {        // izin pengawas masih berlaku → perangkat ini menjadi pemilik sesi
      await bindDevice_(s.sid, h, rec.h);
      await flag_(s, 'PINDAH_PERANGKAT', '');
      return;
    }
    if (!h || h !== rec.prev) await flag_(s, 'PERANGKAT_LAIN', '', 60); // perangkat lama setelah pindah resmi tidak dicatat
    throw new AppError('Ujian ini sedang dikerjakan di perangkat lain. Jika ini ujian Anda, minta pengawas membuka izin pindah perangkat, lalu coba lagi.', 'DEVICE');
  }
  async function loadStudentSession_(sid) { const s = await loadSession_(sid); await checkDevice_(s); return s; }
  /** Autosave mengirim 1–2 jawaban sekali jalan; kiriman borongan ditandai agar bisa diperiksa pengawas. */
  const BULK_ANSWERS = 5;
  const flagBulk_ = (s, changed) => changed >= BULK_ANSWERS ? flag_(s, 'JAWABAN_BORONGAN', changed + ' jawaban masuk dalam satu kiriman', 60) : null;

  async function syncStatus_(s) {
    const ck = 'SYNC_' + s.sid;
    try { if (await c.cache_.get(ck)) return s; await c.cache_.put(ck, '1', 30); } catch (e) { /* tetap cek db */ }
    const cells = await readCells_(SHEET.PESERTA, s.row, ['Session_ID', 'Status', 'Deadline', 'Paused_Ms', 'Pause_Count']);
    if (!cells || String(cells.Session_ID) !== s.sid) throw new AppError('Sesi ujian tidak ditemukan.', 'NO_SESSION');
    mergePause_(s, { deadline: cells.Deadline, pausedMs: cells.Paused_Ms, pauseCount: cells.Pause_Count });
    const dbStatus = String(cells.Status);
    if (FINAL_STATUSES.indexOf(dbStatus) >= 0 && FINAL_STATUSES.indexOf(s.status) < 0) {
      Object.assign(s, sessionFromObj_(await readRowObj_(SHEET.PESERTA, s.row))); await cacheSession_(s);
    } else if (dbStatus === 'STARTED' || dbStatus === 'IN_PROGRESS') s.status = dbStatus;
    return s;
  }
  const pauseEnabled_ = () => cfgBool_('OFFLINE_PAUSE');
  const pauseMaxMs_ = () => Math.max(1, Math.min(1440, cfgNum_('OFFLINE_MAX_PAUSE_MINUTES', 300))) * 60000;
  function pauseAllowance_(s) { if (!pauseEnabled_()) return 0; return Math.max(0, pauseMaxMs_() - (s.pausedMs || 0)); }
  async function markSeen_(s, at) { try { const k = 'SEEN_' + s.sid; if (at > (Number(await c.cache_.get(k)) || 0)) await c.cache_.put(k, String(at), 21600); } catch (e) { /* abaikan */ } }
  function sentAt_(t, now) { const n = num_(t, 0); return n > 0 ? Math.min(now, Math.max(now - 60000, n)) : now; }
  async function persistSeen_(s, at) {
    try { const k = 'SEENDB_' + s.sid; if (await c.cache_.get(k)) return true; await c.cache_.put(k, '1', SEEN_DB_EVERY_S); } catch (e) { /* tetap tulis */ }
    const patch = { Last_Seen: new Date(at) };
    if (s.cs) patch.Client_State = JSON.stringify(s.cs);
    if (!(await patchLive_(s, patch))) return false;
    s.lastSeen = Math.max(s.lastSeen || 0, at); return true;
  }
  async function lastSeen_(s) { let v = 0; try { v = Number(await c.cache_.get('SEEN_' + s.sid)) || 0; } catch (e) { v = 0; } return Math.max(v, s.lastSeen || 0, s.start || 0); }
  async function hardLimit_(s) { const base = s.deadline + GRACE_MS; if (!pauseEnabled_()) return base; return (await lastSeen_(s)) >= s.deadline ? base : base + pauseAllowance_(s); }
  function fmtDur_(ms) { const t = Math.round((ms || 0) / 1000), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), d = t % 60; return [h ? h + ' jam' : '', m ? m + ' menit' : '', (d || (!h && !m)) ? d + ' detik' : ''].filter(Boolean).join(' '); }
  const HIDDEN_FREE_MS = 2 * 60 * 1000;
  async function applyPause_(s, o) {
    o = o || {};
    const raw = Math.floor(num_(o.claimMs, 0));
    const hasClaim = raw >= PAUSE_MIN_MS;
    if (!pauseEnabled_() || isFinal_(s.status) || (!hasClaim && !o.auto)) return 0;
    if (!hasClaim && Date.now() - (await lastSeen_(s)) < AUTO_RESUME_MIN_MS) return 0;
    if (!hasClaim && num_(o.closedAt, 0) > 0) return 0; // halaman ditutup sendiri saat masih online: waktu tetap berjalan, sama seperti berpindah aplikasi
    const r = await withLock_(async () => {
      const now = Date.now();
      const cells = await readCells_(SHEET.PESERTA, s.row, ['Status', 'Deadline', 'Paused_Ms', 'Pause_Count', 'Last_Seen']);
      if (cells) {
        mergePause_(s, { deadline: cells.Deadline, pausedMs: cells.Paused_Ms, pauseCount: cells.Pause_Count });
        s.lastSeen = Math.max(s.lastSeen || 0, toMs_(cells.Last_Seen));
        if (isFinal_(String(cells.Status))) return null;
      }
      await freshPause_(s);
      const seen = await lastSeen_(s);
      const gap = now - seen;
      let claim, hidden = 0, kind;
      if (hasClaim) {
        const ps = num_(o.pauseStart, 0);
        claim = ps > 0 && ps < now ? Math.min(now - ps, raw + 120000) : raw;
        hidden = Math.min(claim, Math.max(0, num_(o.hiddenMs, 0))); kind = 'JEDA';
      } else {
        if (gap < AUTO_RESUME_MIN_MS) { await markSeen_(s, now); return null; }
        claim = gap; kind = 'TERPUTUS';
      }
      const eff = claim - Math.max(0, hidden - HIDDEN_FREE_MS); // sesuai aturan di layar jeda: waktu di luar halaman tidak dikembalikan (toleransi 2 menit)
      if (seen >= s.deadline || eff < PAUSE_MIN_MS) { await markSeen_(s, now); return null; }
      const comp = Math.min(eff, gap, pauseAllowance_(s));
      if (comp < 1000) { await markSeen_(s, now); return null; }
      s.deadline += comp; s.pausedMs = (s.pausedMs || 0) + comp; s.pauseCount = (s.pauseCount || 0) + 1; s.lastSeen = now;
      if (!(await patchLive_(s, { Deadline: new Date(s.deadline), Paused_Ms: s.pausedMs, Pause_Count: s.pauseCount, Last_Seen: new Date(now) }))) return null;
      await markSeen_(s, now);
      await cachePutJSON_('S_' + s.sid, s, 21600);
      return { now, claim, hidden, comp, kind, seen };
    }, 25000);
    if (!r) return 0;
    const closed = num_(o.closedAt, 0);
    const detail = r.kind === 'JEDA'
      ? 'Koneksi terputus ' + fmtDur_(r.claim) + '; waktu dikembalikan ' + fmtDur_(r.comp) + (r.hidden >= 1000 ? '; selama jeda halaman tidak terlihat ' + fmtDur_(r.hidden) + ' (layar mati / membuka aplikasi lain)' : '') + (closed > 0 ? '; halaman sempat ditutup / dimuat ulang' : '')
      : 'Ujian terhenti ' + fmtDur_(r.claim) + ' lalu dibuka lagi' + ' (terputus mendadak: mati listrik / perangkat mati / internet)' + '; waktu dikembalikan ' + fmtDur_(r.comp);
    try {
      await appendObjectAtomic_(SHEET.PELANGGARAN, { Violation_ID: 'V-' + Date.now().toString(36).toUpperCase() + '-' + randomCode_(3), Session_ID: s.sid, Nama_Siswa: s.nama, Jenis_Pelanggaran: 'KONEKSI_TERPUTUS', Timestamp: new Date(r.now), Detail: detail + (r.comp < r.claim ? ' (dibatasi)' : '') + (s.pauseCount >= 3 ? '; jeda ke-' + s.pauseCount : ''), Severity: s.pauseCount >= 3 || r.hidden > HIDDEN_FREE_MS ? 'SEDANG' : 'INFO' });
    } catch (e) { /* log jeda gagal */ }
    await logActivity_(s.nama, r.kind === 'JEDA' ? 'JEDA_KONEKSI' : 'LANJUT_SETELAH_TERPUTUS', s.sid + ' · ' + fmtDur_(r.comp));
    return r.comp;
  }
  async function assignQuestions_(ex, bank, sid) {
    const rng = mulberry32_(hash32_(sid + '|' + (await seedSalt_())));
    const n = Math.min(ex.jumlah, bank.length);
    let chosen;
    if (ex.acakSoal) {
      const ukey = 'usage_' + ex.id;
      const usage = (await cacheGetJSON_(ukey)) || {};
      const scored = bank.map(q => ({ q, s: (usage[q.id] || 0) + rng() * 0.999 }));
      scored.sort((a, b) => a.s - b.s);
      chosen = scored.slice(0, n).map(x => x.q);
      shuffle_(chosen, rng);
      chosen.forEach(q => { usage[q.id] = (usage[q.id] || 0) + 1; });
      try { await cachePutJSON_(ukey, usage, 21600); } catch (e) { /* best-effort */ }
    } else chosen = bank.slice(0, n);
    const types = questionTypes_();
    return chosen.map(q => { let keys = optionKeys_(q); const t = types[q.type] || types.PG; if (ex.acakPilihan && t.shuffle) keys = shuffle_(keys.slice(), rng); return [q.id, keys.join('')]; });
  }
  async function clientQuestions_(s) {
    const map = {}; (await bankAll_(s.mapelId)).forEach(q => { map[q.id] = q; });
    return s.assigned.map((a, i) => {
      const q = map[a[0]];
      if (!q) return { no: i + 1, id: a[0], type: 'PG', text: '(Soal ini telah dihapus oleh admin.)', img: '', opts: [] };
      return { no: i + 1, id: q.id, type: q.type, text: q.text, img: q.img, opts: String(a[1]).split('').filter(k => q[k]).map(k => ({ k, t: q[k] })) };
    });
  }
  const startExam = (p) => respond_(() => {
    p = p || {};
    const who = [p.kelasId, p.mapelId, p.siswaId || normName_(p.nama)].join('|');
    return withLock_(() => startExam_(p), 20000, 'LOCK_START_' + sha256Hex_(who).slice(0, 24)); // dua klik / dua perangkat tidak bisa membuat dua sesi
  }, 'student');
  async function startExam_(p) {
    const mapel = (await activeMapel_()).find(m => String(m.Mapel_ID) === String(p.mapelId));
    if (!mapel) throw new AppError('Mata pelajaran tidak valid.', 'VALIDATION');
    const kelas = (await activeKelas_()).find(k => String(k.Kelas_ID) === String(p.kelasId));
    if (!kelas) throw new AppError('Kelas tidak valid.', 'VALIDATION');
    const roster = await rosterActive_(kelas.Kelas_ID);
    let nama, siswaId = '';
    if (roster.length) {
      const st = roster.find(x => String(x.Siswa_ID) === String(p.siswaId || ''));
      if (!st) throw new AppError(p.siswaId ? 'Nama Anda tidak ada lagi di daftar kelas ini. Daftar nama sudah dimuat ulang — pilih nama Anda lagi.' : 'Daftar nama kelas ini baru saja diperbarui. Silakan pilih nama Anda dari daftar.', 'ROSTER');
      nama = String(st.Nama_Siswa); siswaId = String(st.Siswa_ID);
    } else nama = cleanStudentName_(p.nama);
    const now = Date.now();
    let exams = (await allExams_()).filter(ex => isExamOpen_(ex, now) && ex.mapelId === mapel.Mapel_ID && idsMatch_(ex.kelasIds, kelas.Kelas_ID));
    if (p.ujianId) exams = exams.filter(ex => ex.id === p.ujianId);
    if (!exams.length) throw new AppError('Belum ada ujian aktif untuk mata pelajaran dan kelas ini.', 'NO_EXAM');
    exams.sort((a, b) => b.createdAt - a.createdAt);
    const ex = exams[0];
    const nameKey = [ex.id, kelas.Kelas_ID, normName_(nama)].join('|');
    const lock = deviceLockOn_() && ex.mode === 'UJIAN';
    const dev_ = deviceHash_();
    if (lock && !dev_) throw new AppError('Halaman ujian ini versi lama. Muat ulang halaman, lalu mulai lagi.', 'RELOAD');
    const devKey = 'DEVX_' + ex.id + '_' + dev_;
    let prevRows = await findRows_(SHEET.PESERTA, 'Name_Key', nameKey);
    if (siswaId) {
      (await readColumns_(SHEET.PESERTA, ['Session_ID'], 'siswa_id=eq.' + encodeURIComponent(siswaId) + '&ujian_id=eq.' + encodeURIComponent(ex.id))).forEach(r => { if (prevRows.indexOf(r._row) < 0) prevRows.push(r._row); });
      prevRows.sort((a, b) => a - b);
    }
    for (let i = prevRows.length - 1; i >= 0; i--) {
      const prev = sessionFromObj_(await readRowObj_(SHEET.PESERTA, prevRows[i]));
      if (!isFinal_(prev.status)) {
        if (now <= (await hardLimit_(prev))) { if (lock) { if (await deviceRec_(prev.sid)) await checkDevice_(prev); else await bindDevice_(prev.sid, dev_); await kvSet_(devKey, JSON.stringify({ sid: prev.sid, nama }), now + DEV_TTL_MS); } await cacheSession_(prev); await logActivity_(nama, 'LANJUT_UJIAN', prev.sid); return { sessionId: prev.sid, resumed: true }; }
        await finalizeSession_(prev, SESSION_STATUS.AUTO_SUBMITTED); prev.status = SESSION_STATUS.AUTO_SUBMITTED;
      }
      if (!ex.izinkanUlang) throw new AppError('Anda sudah menyelesaikan ujian ini. Hubungi pengawas jika perlu mengulang.', 'ALREADY_DONE');
    }
    // Perangkat yang sama tidak boleh membuka ujian ini atas nama lain selagi sesi pertamanya masih berjalan.
    let usedBy = '';
    if (lock) {
      const other = safeJson_(await kvGet_(devKey), null);
      if (other && other.sid && normName_(other.nama) !== normName_(nama)) {
        const oo = await findObj_(SHEET.PESERTA, 'Session_ID', other.sid);
        if (oo) {
          const os = sessionFromObj_(oo); const rec = await deviceRec_(os.sid);
          if (!isFinal_(os.status) && rec && rec.h === dev_ && now <= os.deadline + GRACE_MS) throw new AppError('Perangkat ini masih mengerjakan ujian atas nama ' + os.nama + '. Selesaikan dahulu atau hubungi pengawas.', 'DEVICE_BUSY');
          usedBy = os.nama;
        }
      }
    }
    const bank = await bankForExam_(ex, kelas.Kelas_ID);
    if (!bank.length) throw new AppError('Soal untuk ujian ini belum tersedia. Hubungi pengawas.', 'NO_QUESTIONS');
    const sid = genSessionId_();
    const assigned = await assignQuestions_(ex, bank, sid);
    let deadline = now + ex.durasi * 60000;
    if (ex.selesai) deadline = Math.min(deadline, ex.selesai);
    const collect = cfgBool_('COLLECT_DEVICE_INFO');
    const dev = p.device || {};
    const row = {
      Session_ID: sid, Ujian_ID: ex.id, Nama_Siswa: nama, Kelas: kelas.Nama_Kelas, Mapel: mapel.Nama_Mapel,
      Start_Time: new Date(now), End_Time: '', Status: SESSION_STATUS.STARTED, Violation_Count: 0,
      Browser: collect ? str_(dev.browser, 60) : '', Device: collect ? str_(dev.device, 60) : '', IP_Info: '',
      Score: '', Correct: '', Wrong: '', Unanswered: '', Deadline: new Date(deadline), Total_Soal: assigned.length,
      Kelas_ID: kelas.Kelas_ID, Mapel_ID: mapel.Mapel_ID, Name_Key: nameKey,
      Assigned_Questions: JSON.stringify(assigned), Answers_JSON: '{}', Last_Saved: new Date(now), Detail_Saved: '', Siswa_ID: siswaId
    };
    if (lock) { await bindDevice_(sid, dev_); await kvSet_(devKey, JSON.stringify({ sid, nama }), now + DEV_TTL_MS); }
    await appendObjectAtomic_(SHEET.PESERTA, row);
    if (usedBy) await flag_({ sid, nama }, 'PERANGKAT_BERGANTIAN', 'sebelumnya dipakai atas nama ' + usedBy);
    await logActivity_(nama, 'MULAI_UJIAN', sid + ' · ' + ex.nama + ' · ' + kelas.Nama_Kelas);
    return { sessionId: sid, resumed: false };
  }
  async function ensureNotExpired_(s) { await freshPause_(s); if (!isFinal_(s.status) && Date.now() > s.deadline + GRACE_MS) await finalizeSession_(s, SESSION_STATUS.AUTO_SUBMITTED); return s; }
  const getExamSession = (sid, opts) => respond_(async () => {
    opts = opts || {};
    const s = await loadStudentSession_(sid);
    await syncStatus_(s);
    const accept = !!opts.answers && await accepts_(s);
    const comp = await applyPause_(s, { claimMs: opts.pausedMs, hiddenMs: opts.hiddenMs, pauseStart: opts.pauseStart, auto: true, closedAt: opts.closedAt });
    const changed = accept && !isFinal_(s.status) ? mergeAnswers_(s, opts.answers) : 0;
    await ensureNotExpired_(s);
    if (isFinal_(s.status)) return { final: true, result: await studentResult_(s) };
    if (changed) { await flagBulk_(s, changed); if (!(await writeAnswers_(s, Date.now()))) return { final: true, result: await studentResult_(s) }; await cacheSession_(s); }
    await markSeen_(s, Date.now());
    const ex = await examById_(s.ujianId);
    if (!ex) throw new AppError('Ujian tidak ditemukan.', 'NO_EXAM');
    return {
      final: false, sessionId: s.sid, status: s.status, nama: s.nama, kelas: s.kelas, mapel: s.mapel, ujian: ex.nama, mode: ex.mode,
      antiCheat: ex.mode === 'UJIAN', maxViolations: ex.maxPelanggaran, autoStop: ex.autoStop, vc: s.vc, durasi: ex.durasi,
      deadline: s.deadline, serverNow: Date.now(), compensated: comp, pauseEnabled: pauseEnabled_(), pauseLeft: pauseAllowance_(s),
      cs: s.cs || null, questions: await clientQuestions_(s), answers: s.answers || {}
    };
  }, 'student');
  const resumeExam = (sid, pausedMs, answers, hiddenMs, pauseStart) => respond_(async () => {
    const s = await loadStudentSession_(sid);
    await syncStatus_(s);
    const accept = await accepts_(s);
    const comp = await applyPause_(s, { claimMs: pausedMs, hiddenMs, pauseStart });
    const changed = accept && !isFinal_(s.status) ? mergeAnswers_(s, answers) : 0;
    await ensureNotExpired_(s);
    const now = Date.now();
    const ended = async () => ({ ended: true, status: s.status, serverNow: now, result: await studentResult_(s) });
    if (isFinal_(s.status)) return ended();
    await markSeen_(s, now);
    await flagBulk_(s, changed);
    if ((changed || s.status === SESSION_STATUS.STARTED) && !(await writeAnswers_(s, now))) return ended();
    await cacheSession_(s);
    if (isFinal_(s.status)) return ended();
    return { ended: false, compensated: comp, deadline: s.deadline, serverNow: now, status: s.status, vc: s.vc, saved: Object.keys(s.answers).length, changed, pauseLeft: pauseAllowance_(s) };
  }, 'student');
  const getQuestion = (sid, nomor) => respond_(async () => {
    const s = await loadStudentSession_(sid);
    if (isFinal_(s.status)) throw new AppError('Ujian sudah selesai.', 'ENDED');
    const qs = await clientQuestions_(s);
    const q = qs[num_(nomor, 1) - 1];
    if (!q) throw new AppError('Nomor soal tidak valid.', 'VALIDATION');
    return q;
  }, 'student');
  function mergeAnswers_(s, answers) {
    const allowed = {}; s.assigned.forEach(a => { allowed[a[0]] = String(a[1]); });
    let changed = 0;
    Object.keys(answers || {}).slice(0, 500).forEach(qid => {
      if (!(qid in allowed)) return;
      const k = String(answers[qid] == null ? '' : answers[qid]).trim().toUpperCase();
      if (k === '') { if (s.answers[qid]) { delete s.answers[qid]; changed++; } return; }
      if (k.length !== 1 || allowed[qid].indexOf(k) < 0) return;
      if (s.answers[qid] !== k) { s.answers[qid] = k; changed++; }
    });
    return changed;
  }
  async function accepts_(s) { await freshPause_(s); return !isFinal_(s.status) && Date.now() <= (await hardLimit_(s)); }
  async function writeAnswers_(s, now, seenAt) {
    const patch = { Answers_JSON: JSON.stringify(s.answers), Last_Saved: new Date(now), Last_Seen: new Date(seenAt || now) };
    if (s.cs) patch.Client_State = JSON.stringify(s.cs);
    try { await c.cache_.put('SEENDB_' + s.sid, '1', SEEN_DB_EVERY_S); } catch (e) { /* abaikan */ }
    if (s.status === SESSION_STATUS.STARTED) patch.Status = SESSION_STATUS.IN_PROGRESS;
    if (!(await patchLive_(s, patch))) return false;
    if (patch.Status) s.status = patch.Status;
    return true;
  }
  const saveAnswersBatch = (sid, answers, sentAt, cs) => respond_(async () => {
    const s = await loadStudentSession_(sid);
    await syncStatus_(s);
    const now = Date.now();
    if (isFinal_(s.status)) return { ended: true, status: s.status, serverNow: now };
    await freshPause_(s);
    if (now > s.deadline + GRACE_MS) { await finalizeSession_(s, SESSION_STATUS.AUTO_SUBMITTED); return { ended: true, status: s.status, serverNow: now }; }
    const seenAt = sentAt_(sentAt, now);
    await markSeen_(s, seenAt);
    const cc = cleanClientState_(cs, s); if (cc) s.cs = cc;
    const changed = mergeAnswers_(s, answers);
    await flagBulk_(s, changed);
    const live = changed || s.status === SESSION_STATUS.STARTED ? await writeAnswers_(s, now, seenAt) : await persistSeen_(s, seenAt);
    if (live) await cacheSession_(s);
    if (!live || isFinal_(s.status)) return { ended: true, status: s.status, serverNow: now };
    return { ended: false, saved: Object.keys(s.answers).length, changed, serverNow: now, deadline: s.deadline, status: s.status, vc: s.vc };
  }, 'student');
  const saveAnswer = (sid, soalId, key) => { const a = {}; a[String(soalId)] = key; return saveAnswersBatch(sid, a); };
  const submitExam = (sid, answers, reason, pending) => respond_(async () => {
    const s = await loadStudentSession_(sid);
    await syncStatus_(s);
    if (!isFinal_(s.status)) {
      const now = Date.now();
      await freshPause_(s);
      await logPending_(s, pending);
      const late = now > s.deadline + GRACE_MS;
      const changed = now <= (await hardLimit_(s)) ? mergeAnswers_(s, answers) : 0;
      if (late && changed) await flag_(s, 'KIRIM_TERLAMBAT', changed + ' jawaban berubah, ' + fmtDur_(now - s.deadline) + ' setelah waktu habis');
      else await flagBulk_(s, changed);
      const timeUp = reason === 'timeout' || now > s.deadline;
      await finalizeSession_(s, timeUp ? SESSION_STATUS.AUTO_SUBMITTED : SESSION_STATUS.SUBMITTED);
    }
    return studentResult_(s);
  }, 'student');
  const getStudentResult = (sid) => respond_(async () => {
    const s = await loadStudentSession_(sid);
    await syncStatus_(s);
    await ensureNotExpired_(s);
    if (!isFinal_(s.status)) throw new AppError('Ujian belum selesai.', 'NOT_FINISHED');
    return studentResult_(s);
  }, 'student');
  async function computeScore_(s) {
    const map = {}; (await bankAll_(s.mapelId)).forEach(q => { map[q.id] = q; });
    let correct = 0, wrong = 0, unanswered = 0, wSum = 0, wCorrect = 0;
    const now = new Date();
    const details = s.assigned.map((a, i) => {
      const q = map[a[0]]; const ans = (s.answers && s.answers[a[0]]) || ''; const key = q ? q.ans : ''; const w = q ? q.bobot : 1;
      wSum += w; let ok = false;
      if (!ans) unanswered++; else if (q && ans === key) { correct++; wCorrect += w; ok = true; } else wrong++;
      return { Session_ID: s.sid, Soal_ID: a[0], Nomor_Soal: i + 1, Jawaban_Siswa: ans, Jawaban_Benar: key, Is_Correct: ok, Timestamp: now };
    });
    return { total: s.assigned.length, correct, wrong, unanswered, score: wSum > 0 ? round2_(wCorrect / wSum * 100) : 0, details };
  }
  async function finalizeSession_(s, status) {
    const fresh = await readRowObj_(SHEET.PESERTA, s.row);
    if (String(fresh.Session_ID) !== s.sid) throw new AppError('Sesi ujian tidak ditemukan.', 'NO_SESSION');
    if (isFinal_(String(fresh.Status))) { Object.assign(s, sessionFromObj_(fresh)); await cacheSession_(s); return s; }
    const r = await computeScore_(s);
    const now = new Date();
    const won = await updateRowUnlessIn_(SHEET.PESERTA, s.row, { End_Time: now, Status: status, Score: r.score, Correct: r.correct, Wrong: r.wrong, Unanswered: r.unanswered, Total_Soal: r.total, Answers_JSON: JSON.stringify(s.answers || {}), Last_Saved: now, Detail_Saved: 'TRUE' }, 'Status', FINAL_STATUSES);
    if (!won) { Object.assign(s, sessionFromObj_(await readRowObj_(SHEET.PESERTA, s.row))); await cacheSession_(s); return s; }
    await appendObjects_(SHEET.JAWABAN, r.details, { ignoreDuplicates: 'session_id,soal_id' });
    Object.assign(s, { status, end: now.getTime(), score: r.score, correct: r.correct, wrong: r.wrong, unanswered: r.unanswered, total: r.total });
    await cacheSession_(s);
    await logActivity_(s.nama, status === 'SUBMITTED' ? 'SUBMIT' : status === 'BLOCKED' ? 'DIHENTIKAN' : 'AUTO_SUBMIT', s.sid + ' · nilai ' + s.score);
    return s;
  }
  const calculateResult = (token, sid) => adminApi_(token, async () => {
    const s = await loadSession_(sid);
    await syncStatus_(s);
    const r = await computeScore_(s);
    if (isFinal_(s.status)) { await updateRow_(SHEET.PESERTA, s.row, { Score: r.score, Correct: r.correct, Wrong: r.wrong, Unanswered: r.unanswered, Total_Soal: r.total }); Object.assign(s, { score: r.score, correct: r.correct, wrong: r.wrong, unanswered: r.unanswered, total: r.total }); await cacheSession_(s); }
    delete r.details; return r;
  });
  async function studentResult_(s) {
    const ex = (await examById_(s.ujianId)) || { nama: '', tampilan: 'NILAI', mode: 'UJIAN' };
    const showScore = ex.tampilan !== 'TIDAK';
    // Latihan & ujian memakai bank soal yang sama: tahan kunci jawaban selama ada ujian mapel ini yang terbuka.
    const now_ = Date.now();
    const wantReview = ex.mode === 'LATIHAN' && ex.tampilan === 'LENGKAP';
    const held = wantReview && (await allExams_()).some(e => e.mode === 'UJIAN' && e.mapelId === s.mapelId && isExamOpen_(e, now_));
    const showReview = wantReview && !held;
    const kkm = cfgNum_('KKM', 75);
    const out = {
      final: true, sessionId: s.sid, status: s.status, statusLabel: STATUS_LABEL[s.status] || s.status, nama: s.nama, kelas: s.kelas, mapel: s.mapel, ujian: ex.nama, mode: ex.mode,
      message: s.status === 'BLOCKED' ? 'Ujian Anda dihentikan otomatis karena jumlah pelanggaran mencapai batas. Jawaban yang sudah tersimpan tetap dinilai.' : (cfg_('FINISH_MESSAGE') || ''),
      showScore, showReview
    };
    if (held) out.message = 'Pembahasan ditahan sementara karena ujian mata pelajaran ini sedang berlangsung.';
    if (showScore) Object.assign(out, { total: s.total || s.assigned.length, correct: s.correct, wrong: s.wrong, unanswered: s.unanswered, score: s.score, kkm, lulus: s.score >= kkm });
    if (showReview) {
      const map = {}; (await bankAll_(s.mapelId)).forEach(q => { map[q.id] = q; });
      out.review = s.assigned.map((a, i) => {
        const q = map[a[0]];
        if (!q) return { no: i + 1, text: '(Soal telah dihapus)', opts: [], your: '', correct: '', ok: false, bahas: '' };
        const your = (s.answers || {})[a[0]] || '';
        return { no: i + 1, text: q.text, img: q.img, type: q.type, opts: String(a[1]).split('').filter(k => q[k]).map(k => ({ k, t: q[k] })), your, correct: q.ans, ok: !!your && your === q.ans, bahas: q.bahas };
      });
    }
    return out;
  }
  async function autoCloseExpiredSessions() {
    if (!cfgBool_('AUTO_SUBMIT')) return 0;
    const now = Date.now();
    const rows = await readColumns_(SHEET.PESERTA, ['Session_ID', 'Status', 'Deadline'], 'status=not.in.(' + FINAL_STATUSES.join(',') + ')');
    let n = 0;
    for (const r of rows) {
      if (isFinal_(String(r.Status))) continue;
      if (toMs_(r.Deadline) + GRACE_MS >= now) continue;
      try {
        const cached = await cacheGetJSON_('S_' + r.Session_ID);
        const s = cached || sessionFromObj_(await readRowObj_(SHEET.PESERTA, r._row));
        if (now <= (await hardLimit_(s))) continue;
        await finalizeSession_(s, SESSION_STATUS.AUTO_SUBMITTED); n++;
      } catch (e) { /* lewati sesi bermasalah */ }
    }
    return n;
  }
  const runAutoClose = () => respond_(async () => ({ closed: await autoCloseExpiredSessions() }), 'student');

  /* ============================================================ Security (pelanggaran) */
  const VIOLATION_TYPES = {
    TAB_HIDDEN: { label: 'Meninggalkan halaman ujian / berpindah aplikasi', severity: 'TINGGI', counts: true },
    FOCUS_LOST: { label: 'Jendela ujian kehilangan fokus', severity: 'SEDANG', counts: true },
    FULLSCREEN_EXIT: { label: 'Keluar dari mode layar penuh', severity: 'SEDANG', counts: true },
    SCREENSHOT_KEY: { label: 'Menekan tombol tangkapan layar (Print Screen / Cmd+Shift+3/4/5)', severity: 'SEDANG', counts: true },
    PAGE_CLOSED: { label: 'Halaman ujian ditutup / dimuat ulang lalu dibuka lagi', severity: 'RENDAH', counts: false },
    COPY_ATTEMPT: { label: 'Mencoba menyalin / menempel / klik kanan', severity: 'RENDAH', counts: false },
    DEVTOOLS_KEY: { label: 'Menekan pintasan keyboard terlarang', severity: 'RENDAH', counts: false },
    LAYAR_TERBAGI: { label: 'Layar terbagi dua / jendela ujian dikecilkan', severity: 'SEDANG', counts: false },
    LAYAR_KEDUA: { label: 'Layar tambahan (monitor/proyektor) terhubung saat ujian', severity: 'SEDANG', counts: false },
    PERANGKAT_LAIN: { label: 'Perangkat lain mencoba membuka ujian siswa ini (ditolak)', severity: 'TINGGI', counts: false, serverOnly: true },
    PINDAH_PERANGKAT: { label: 'Ujian dipindah ke perangkat lain dengan izin pengawas', severity: 'INFO', counts: false, serverOnly: true },
    PERANGKAT_BERGANTIAN: { label: 'Perangkat ini sudah pernah dipakai untuk ujian yang sama', severity: 'RENDAH', counts: false, serverOnly: true },
    JAWABAN_BORONGAN: { label: 'Banyak jawaban masuk sekaligus', severity: 'SEDANG', counts: false, serverOnly: true },
    KIRIM_TERLAMBAT: { label: 'Jawaban dikirim setelah waktu habis (perangkat sempat terputus)', severity: 'SEDANG', counts: false, serverOnly: true },
    KONEKSI_TERPUTUS: { label: 'Koneksi terputus — ujian dijeda', severity: 'INFO', counts: false, serverOnly: true }
  };
  /** Pelanggaran yang belum sempat terkirim (saat offline) dibawa bersama pengumpulan agar tidak hilang. */
  async function logPending_(s, list) {
    if (!Array.isArray(list) || !list.length) return;
    const ex = await examById_(s.ujianId); if (!ex || ex.mode !== 'UJIAN') return;
    let n = 0;
    for (const p of list.slice(0, 10)) {
      const vt = Array.isArray(p) && Object.prototype.hasOwnProperty.call(VIOLATION_TYPES, p[0]) ? VIOLATION_TYPES[p[0]] : null;
      if (!vt || vt.serverOnly) continue;
      await flag_(s, p[0], str_(p[1], 160) + ' (terkirim saat dikumpulkan)'); if (vt.counts) n++;
    }
    if (n) { s.vc = (s.vc || 0) + n; await setCell_(SHEET.PESERTA, s.row, 'Violation_Count', s.vc); }
  }
  const logViolation = (sid, type, detail, sentAt) => respond_(async () => {
    const vt = VIOLATION_TYPES[type];
    if (!vt || vt.serverOnly) throw new AppError('Jenis pelanggaran tidak dikenal.', 'VALIDATION');
    const s = await loadStudentSession_(sid);
    await syncStatus_(s);
    await markSeen_(s, sentAt_(sentAt, Date.now()));
    const ex = await examById_(s.ujianId);
    const base = { count: s.vc, max: ex ? ex.maxPelanggaran : 3, level: 0, blocked: false, autoStop: !!(ex && ex.autoStop) };
    if (isFinal_(s.status) || !ex || ex.mode !== 'UJIAN') return base;
    const tkey = 'vthr_' + s.sid + '_' + (vt.counts ? 'C' : type);
    if (await c.cache_.get(tkey)) return Object.assign(base, { throttled: true });
    await c.cache_.put(tkey, '1', vt.counts ? 4 : 30);
    if (vt.counts) { s.vc = (s.vc || 0) + 1; await setCell_(SHEET.PESERTA, s.row, 'Violation_Count', s.vc); }
    await appendObjectAtomic_(SHEET.PELANGGARAN, { Violation_ID: 'V-' + Date.now().toString(36).toUpperCase() + '-' + randomCode_(3), Session_ID: s.sid, Nama_Siswa: s.nama, Jenis_Pelanggaran: type, Timestamp: new Date(), Detail: (vt.label + (detail ? ' — ' + str_(detail, 200) : '')), Severity: vt.severity });
    await cacheSession_(s);
    const out = Object.assign(base, { count: s.vc, level: vt.counts ? Math.min(s.vc, 3) : 0 });
    if (vt.counts && ex.autoStop && s.vc >= ex.maxPelanggaran) { await finalizeSession_(s, SESSION_STATUS.BLOCKED); out.blocked = true; out.result = await studentResult_(s); }
    return out;
  }, 'student');

  /* ============================================================ AdminData */
  function examAdminView_(ex) { return Object.assign({}, ex, { mulaiStr: ex.mulai ? fmt_(ex.mulai, "yyyy-MM-dd'T'HH:mm") : '', selesaiStr: ex.selesai ? fmt_(ex.selesai, "yyyy-MM-dd'T'HH:mm") : '', open: isExamOpen_(ex, Date.now()), kategoriStr: ex.kategori.join(', ') }); }
  const getAdminRefs = (token) => adminApi_(token, async () => {
    // Pembacaan paralel: kategori (BANK), siswa, mapel, kelas, ujian.
    const [bankCols, siswa, mapelRows, kelasRows, exams] = await Promise.all([
      readColumns_(SHEET.BANK, ['Soal_ID', 'Kategori']), rosterAll_(),
      cachedObjects_(SHEET.MAPEL), cachedObjects_(SHEET.KELAS), allExams_()
    ]);
    const kat = {};
    bankCols.forEach(r => { if (r.Kategori) kat[String(r.Kategori)] = true; });
    return {
      mapel: mapelRows.map(m => ({ id: m.Mapel_ID, nama: m.Nama_Mapel, kode: m.Kode_Mapel, status: String(m.Status || 'AKTIF').toUpperCase() })),
      kelas: kelasRows.map(k => ({ id: k.Kelas_ID, nama: k.Nama_Kelas, jurusan: k.Jurusan, tingkat: k.Tingkat, status: String(k.Status || 'AKTIF').toUpperCase() })),
      ujian: exams.map(examAdminView_), kategori: Object.keys(kat).sort(), config: configMap_(),
      siswaCount: siswa.reduce((m, s) => { m[s.Kelas_ID] = (m[s.Kelas_ID] || 0) + 1; return m; }, {}), appUrl: env.APP_PUBLIC_URL || ''
    };
  });
  const getDashboard = (token) => adminApi_(token, async () => {
    const now = Date.now();
    const today = fmt_(new Date(), 'yyyy-MM-dd');
    // Pembacaan paralel semua sumber dashboard yang independen.
    const [peserta, exams, bankCols, mapelRows, logsRaw, defPw] = await Promise.all([
      readColumns_(SHEET.PESERTA, ['Session_ID', 'Ujian_ID', 'Start_Time', 'Status', 'Score', 'Deadline']),
      allExams_(), readColumns_(SHEET.BANK, ['Soal_ID']), cachedObjects_(SHEET.MAPEL),
      readLast_(SHEET.LOG, 10).catch(() => []), props_.get('ADMIN_DEFAULT_PW').catch(() => null)
    ]);
    const finished = peserta.filter(p => isFinal_(String(p.Status)));
    const scores = finished.map(p => num_(p.Score, 0));
    const avg = scores.length ? round2_(scores.reduce((a, b) => a + b, 0) / scores.length) : 0;
    const buckets = [{ label: '0–59', min: 0, max: 59.999, n: 0 }, { label: '60–69', min: 60, max: 69.999, n: 0 }, { label: '70–79', min: 70, max: 79.999, n: 0 }, { label: '80–89', min: 80, max: 89.999, n: 0 }, { label: '90–100', min: 90, max: 100, n: 0 }];
    scores.forEach(s => { const b = buckets.find(x => s >= x.min && s <= x.max); if (b) b.n++; });
    const days = [];
    for (let i = 6; i >= 0; i--) { const d = new Date(now - i * 86400000); days.push({ key: fmt_(d, 'yyyy-MM-dd'), label: fmt_(d, 'dd/MM'), n: 0 }); }
    peserta.forEach(p => { const d = days.find(x => x.key === fmt_(p.Start_Time, 'yyyy-MM-dd')); if (d) d.n++; });
    const bankCount = bankCols.length;
    const running = peserta.filter(p => !isFinal_(String(p.Status)) && toMs_(p.Deadline) > now);
    const activeExams = exams.filter(e => isExamOpen_(e, now)).map(e => ({ id: e.id, nama: e.nama, mode: e.mode, durasi: e.durasi, jumlah: e.jumlah, berjalan: running.filter(p => p.Ujian_ID === e.id).length, selesai: finished.filter(p => p.Ujian_ID === e.id).length }));
    const logs = (logsRaw || []).map(r => ({ t: fmt_(r.Timestamp, 'dd/MM HH:mm'), aktor: r.Aktor, aksi: r.Aksi, detail: r.Detail }));
    return {
      totalPeserta: peserta.length, totalUjian: exams.length, totalMapel: mapelRows.length, totalSoal: bankCount,
      pesertaHariIni: peserta.filter(p => fmt_(p.Start_Time, 'yyyy-MM-dd') === today).length, ujianAktif: activeExams.length, ujianSelesai: finished.length, sedangMengerjakan: running.length,
      rataRata: avg, kkm: cfgNum_('KKM', 75), lulus: scores.filter(s => s >= cfgNum_('KKM', 75)).length,
      distribusi: buckets.map(b => ({ label: b.label, n: b.n })), harian: days, activeExams, logs, defaultPassword: defPw === 'TRUE'
    };
  });
  async function examDataFromInput_(d, refs) {
    d = d || {};
    const nama = str_(d.nama, 150);
    if (nama.length < 3) throw new AppError('Nama ujian minimal 3 karakter.', 'VALIDATION');
    if (!refs.mapelById[d.mapelId]) throw new AppError('Mata pelajaran tidak valid.', 'VALIDATION');
    let kelasIds = Array.isArray(d.kelasIds) ? d.kelasIds.map(String) : parseIds_(d.kelasIds);
    if (!kelasIds.length) throw new AppError('Pilih minimal satu kelas.', 'VALIDATION');
    if (kelasIds.indexOf('ALL') < 0) kelasIds.forEach(id => { if (!refs.kelasById[id]) throw new AppError('Kelas ' + id + ' tidak valid.', 'VALIDATION'); });
    const jumlah = Math.round(num_(d.jumlah, 0));
    if (jumlah < 1 || jumlah > 500) throw new AppError('Jumlah soal harus 1–500.', 'VALIDATION');
    const durasi = Math.round(num_(d.durasi, 0));
    if (durasi < 1 || durasi > 600) throw new AppError('Durasi harus 1–600 menit.', 'VALIDATION');
    const maxV = Math.round(num_(d.maxPelanggaran, cfgNum_('MAX_VIOLATIONS', 3)));
    if (maxV < 1 || maxV > 50) throw new AppError('Batas pelanggaran harus 1–50.', 'VALIDATION');
    const mulai = parseLocalDate_(d.mulai); const selesai = parseLocalDate_(d.selesai);
    if (mulai && selesai && selesai.getTime() <= mulai.getTime()) throw new AppError('Tanggal selesai harus setelah tanggal mulai.', 'VALIDATION');
    const status = ['AKTIF', 'NONAKTIF', 'DRAFT'].indexOf(String(d.status).toUpperCase()) >= 0 ? String(d.status).toUpperCase() : 'AKTIF';
    return {
      Nama_Ujian: nama, Mapel_ID: d.mapelId, Kelas_ID: kelasIds.indexOf('ALL') >= 0 ? 'ALL' : kelasIds.join(','),
      Jumlah_Soal: jumlah, Durasi_Menit: durasi, Acak_Soal: !!d.acakSoal, Acak_Pilihan: !!d.acakPilihan, Status: status,
      Tanggal_Mulai: mulai || '', Tanggal_Selesai: selesai || '', Mode: String(d.mode).toUpperCase() === 'LATIHAN' ? 'LATIHAN' : 'UJIAN',
      Tampilan_Hasil: normTampilan_(d.tampilan), Izinkan_Ulang: !!d.izinkanUlang, Max_Pelanggaran: maxV, Auto_Stop: !!d.autoStop, Kategori: parseKategori_(d.kategori).join(', ')
    };
  }
  const getExams = (token) => adminApi_(token, async () => {
    const counts = {};
    (await readColumns_(SHEET.PESERTA, ['Session_ID', 'Ujian_ID', 'Status'])).forEach(p => { const cc = counts[p.Ujian_ID] || (counts[p.Ujian_ID] = { total: 0, selesai: 0 }); cc.total++; if (isFinal_(String(p.Status))) cc.selesai++; });
    const exams = await allExams_();
    const out = [];
    for (const ex of exams) {
      const v = examAdminView_(ex);
      v.bank = (await bankAll_(ex.mapelId)).filter(q => q.status === 'AKTIF' && (ex.kelasIds.indexOf('ALL') >= 0 || q.kelasIds.indexOf('ALL') >= 0 || ex.kelasIds.some(id => q.kelasIds.indexOf(id) >= 0)) && (!ex.kategori.length || ex.kategori.indexOf(q.kat.toUpperCase()) >= 0)).length;
      v.peserta = counts[ex.id] || { total: 0, selesai: 0 };
      out.push(v);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  });
  const createExam = (token, d) => adminApi_(token, async () => {
    const data = await examDataFromInput_(d, await refMaps_());
    return withLock_(async () => { const id = (await nextSeqId_(SHEET.UJIAN, 'Ujian_ID', 'UJN', 3))(); await appendObjects_(SHEET.UJIAN, [Object.assign({ Ujian_ID: id, Created_At: new Date() }, data)]); await logActivity_('ADMIN', 'BUAT_UJIAN', id + ' · ' + data.Nama_Ujian); return { id }; });
  });
  const updateExam = (token, id, d) => adminApi_(token, async () => {
    const data = await examDataFromInput_(d, await refMaps_());
    const row = await findRow_(SHEET.UJIAN, 'Ujian_ID', id);
    if (!row) throw new AppError('Ujian tidak ditemukan.', 'NOT_FOUND');
    await updateRow_(SHEET.UJIAN, row, data); await logActivity_('ADMIN', 'UBAH_UJIAN', id + ' · ' + data.Nama_Ujian); return { id };
  });
  const setExamStatus = (token, id, status) => adminApi_(token, async () => {
    const row = await findRow_(SHEET.UJIAN, 'Ujian_ID', id);
    if (!row) throw new AppError('Ujian tidak ditemukan.', 'NOT_FOUND');
    const st = String(status).toUpperCase() === 'AKTIF' ? 'AKTIF' : 'NONAKTIF';
    await updateRow_(SHEET.UJIAN, row, { Status: st }); await logActivity_('ADMIN', 'UBAH_UJIAN', id + ' status → ' + st); return { id, status: st };
  });
  const deleteExam = (token, id) => adminApi_(token, () => withLock_(async () => {
    const row = await findRow_(SHEET.UJIAN, 'Ujian_ID', id);
    if (!row) throw new AppError('Ujian tidak ditemukan.', 'NOT_FOUND');
    const used = (await findRows_(SHEET.PESERTA, 'Ujian_ID', id)).length;
    if (used) throw new AppError('Ujian sudah memiliki ' + used + ' peserta sehingga tidak dapat dihapus. Nonaktifkan saja agar rekap nilai tetap aman.', 'IN_USE');
    await deleteRow_(SHEET.UJIAN, row); await logActivity_('ADMIN', 'HAPUS_UJIAN', id); return true;
  }));
  const saveSubject = (token, d) => adminApi_(token, async () => {
    d = d || {};
    const nama = str_(d.nama, 120); const kode = str_(d.kode, 20).toUpperCase();
    if (nama.length < 2) throw new AppError('Nama mata pelajaran wajib diisi.', 'VALIDATION');
    const status = String(d.status || 'AKTIF').toUpperCase() === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF';
    return withLock_(async () => {
      const all = await readObjects_(SHEET.MAPEL);
      const dup = all.find(m => m.Mapel_ID !== d.id && (normName_(m.Nama_Mapel) === normName_(nama) || (kode && normName_(m.Kode_Mapel) === kode)));
      if (dup) throw new AppError('Nama atau kode mata pelajaran sudah dipakai.', 'VALIDATION');
      if (d.id) { const row = await findRow_(SHEET.MAPEL, 'Mapel_ID', d.id); if (!row) throw new AppError('Mata pelajaran tidak ditemukan.', 'NOT_FOUND'); await updateRow_(SHEET.MAPEL, row, { Nama_Mapel: nama, Kode_Mapel: kode, Status: status }); await logActivity_('ADMIN', 'UBAH_MAPEL', d.id + ' · ' + nama); return { id: d.id }; }
      const id = (await nextSeqId_(SHEET.MAPEL, 'Mapel_ID', 'MPL', 3))();
      await appendObjects_(SHEET.MAPEL, [{ Mapel_ID: id, Nama_Mapel: nama, Kode_Mapel: kode, Status: status, Created_At: new Date() }]);
      await logActivity_('ADMIN', 'TAMBAH_MAPEL', id + ' · ' + nama); return { id };
    });
  });
  const deleteSubject = (token, id) => adminApi_(token, () => withLock_(async () => {
    const row = await findRow_(SHEET.MAPEL, 'Mapel_ID', id);
    if (!row) throw new AppError('Mata pelajaran tidak ditemukan.', 'NOT_FOUND');
    if ((await findRows_(SHEET.BANK, 'Mapel_ID', id)).length || (await findRows_(SHEET.UJIAN, 'Mapel_ID', id)).length) throw new AppError('Mata pelajaran masih dipakai di bank soal/ujian. Nonaktifkan saja.', 'IN_USE');
    await deleteRow_(SHEET.MAPEL, row); await logActivity_('ADMIN', 'HAPUS_MAPEL', id); return true;
  }));
  const saveClass = (token, d) => adminApi_(token, async () => {
    d = d || {};
    const nama = str_(d.nama, 60).replace(/\s+/g, ' ');
    if (nama.length < 2) throw new AppError('Nama kelas wajib diisi.', 'VALIDATION');
    if (/[,;]/.test(nama)) throw new AppError('Nama kelas tidak boleh mengandung koma atau titik koma.', 'VALIDATION');
    const status = String(d.status || 'AKTIF').toUpperCase() === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF';
    const data = { Nama_Kelas: nama, Jurusan: str_(d.jurusan, 60), Tingkat: str_(d.tingkat, 10).toUpperCase(), Status: status };
    return withLock_(async () => {
      const dup = (await readObjects_(SHEET.KELAS)).find(k => k.Kelas_ID !== d.id && normName_(k.Nama_Kelas) === normName_(nama));
      if (dup) throw new AppError('Nama kelas sudah dipakai.', 'VALIDATION');
      if (d.id) { const row = await findRow_(SHEET.KELAS, 'Kelas_ID', d.id); if (!row) throw new AppError('Kelas tidak ditemukan.', 'NOT_FOUND'); await updateRow_(SHEET.KELAS, row, data); await logActivity_('ADMIN', 'UBAH_KELAS', d.id + ' · ' + nama); return { id: d.id }; }
      const id = (await nextSeqId_(SHEET.KELAS, 'Kelas_ID', 'KLS', 3))();
      await appendObjects_(SHEET.KELAS, [Object.assign({ Kelas_ID: id, Created_At: new Date() }, data)]);
      await logActivity_('ADMIN', 'TAMBAH_KELAS', id + ' · ' + nama); return { id };
    });
  });
  const deleteClass = (token, id) => adminApi_(token, () => withLock_(async () => {
    const row = await findRow_(SHEET.KELAS, 'Kelas_ID', id);
    if (!row) throw new AppError('Kelas tidak ditemukan.', 'NOT_FOUND');
    if ((await findRows_(SHEET.PESERTA, 'Kelas_ID', id)).length) throw new AppError('Kelas sudah memiliki data peserta ujian. Nonaktifkan saja.', 'IN_USE');
    const ns = (await findRows_(SHEET.SISWA, 'Kelas_ID', id)).length;
    if (ns) throw new AppError('Kelas masih memiliki ' + ns + ' siswa di Data Siswa. Hapus atau pindahkan siswanya dulu, atau nonaktifkan kelas.', 'IN_USE');
    await deleteRow_(SHEET.KELAS, row); await logActivity_('ADMIN', 'HAPUS_KELAS', id); return true;
  }));
  const getSettings = (token) => adminApi_(token, async () => {
    const map = configMap_(); const desc = {}; DEFAULT_CONFIG.forEach(r => { desc[r[0]] = r[2]; });
    return EDITABLE_CONFIG.map(k => ({ key: k, value: map[k] == null ? '' : map[k], description: desc[k] || '' }));
  });
  const saveSettings = (token, values) => adminApi_(token, async () => {
    values = values || {};
    const numeric = { DEFAULT_DURATION: [1, 600], DEFAULT_QUESTION_COUNT: [1, 500], KKM: [0, 100], MAX_VIOLATIONS: [1, 50], ADMIN_SESSION_MINUTES: [10, 360], OFFLINE_MAX_PAUSE_MINUTES: [1, 1440] };
    const bools = ['DEFAULT_ACAK_SOAL', 'DEFAULT_ACAK_PILIHAN', 'AUTO_STOP_ON_MAX', 'AUTO_SUBMIT', 'COLLECT_DEVICE_INFO', 'OFFLINE_PAUSE', 'KUNCI_PERANGKAT'];
    const clean = {};
    Object.keys(values).forEach(k => {
      if (EDITABLE_CONFIG.indexOf(k) < 0) return;
      let v = str_(values[k], 500);
      if (numeric[k]) { const n = Number(v); if (!isFinite(n) || n < numeric[k][0] || n > numeric[k][1]) throw new AppError(k + ' harus angka ' + numeric[k][0] + '–' + numeric[k][1] + '.', 'VALIDATION'); v = String(n); }
      if (bools.indexOf(k) >= 0) v = bool_(v) ? 'TRUE' : 'FALSE';
      if (k === 'DEFAULT_TAMPILAN_HASIL') v = normTampilan_(v);
      if (k === 'DEFAULT_MODE') v = v.toUpperCase() === 'LATIHAN' ? 'LATIHAN' : 'UJIAN';
      if (k === 'TEMA_LATAR') v = normTema_(v);
      if (k === 'EFEK_KACA') v = v.toUpperCase() === 'RINGAN' ? 'RINGAN' : 'OPTIK';
      if (k === 'LOGO_URL' && v && !/^https:\/\//i.test(v)) throw new AppError('URL logo harus diawali https://', 'VALIDATION');
      if (k === 'APP_NAME' && !v) throw new AppError('Nama aplikasi wajib diisi.', 'VALIDATION');
      clean[k] = v;
    });
    await withLock_(async () => {
      const objs = await readObjects_(SHEET.CONFIG);
      const toAppend = [];
      for (const k of Object.keys(clean)) { const o = objs.find(x => String(x.SETTING) === k); if (o) await updateRow_(SHEET.CONFIG, o._row, { VALUE: clean[k] }); else toAppend.push(k); }
      if (toAppend.length) { const desc = {}; DEFAULT_CONFIG.forEach(r => { desc[r[0]] = r[2]; }); await appendObjects_(SHEET.CONFIG, toAppend.map((k, i) => ({ ID: objs.length + i + 1, SETTING: k, VALUE: clean[k], DESCRIPTION: desc[k] || '' }))); }
    });
    await getConfigMap_(); // muat ulang config agar nilai terbaru dikembalikan
    await logActivity_('ADMIN', 'UBAH_PENGATURAN', Object.keys(clean).join(', '));
    return getPublicConfig_();
  });
  const clearAppCache = (token) => adminApi_(token, async () => { [SHEET.CONFIG, SHEET.MAPEL, SHEET.KELAS, SHEET.UJIAN, SHEET.BANK].forEach(bumpMemo_); await logActivity_('ADMIN', 'BERSIHKAN_CACHE', 'Cache data referensi diperbarui'); return true; });

  /* ============================================================ Result */
  const RESULT_COLS = ['Session_ID', 'Ujian_ID', 'Nama_Siswa', 'Kelas', 'Mapel', 'Start_Time', 'End_Time', 'Status', 'Violation_Count', 'Score', 'Correct', 'Wrong', 'Unanswered', 'Total_Soal', 'Kelas_ID', 'Mapel_ID'];
  async function filteredSessions_(f) {
    f = f || {};
    const kkm = cfgNum_('KKM', 75);
    const exams = {}; (await allExams_()).forEach(e => { exams[e.id] = e; });
    const nama = normName_(f.nama);
    const rows = (await readColumns_(SHEET.PESERTA, RESULT_COLS)).filter(r => {
      const st = String(r.Status);
      if (f.finishedOnly !== false && !isFinal_(st)) return false;
      if (f.status && st !== f.status) return false;
      if (f.mapelId && String(r.Mapel_ID) !== f.mapelId) return false;
      if (f.kelasId && String(r.Kelas_ID) !== f.kelasId) return false;
      if (f.ujianId && String(r.Ujian_ID) !== f.ujianId) return false;
      const d = fmt_(r.Start_Time, 'yyyy-MM-dd');
      if (f.dateFrom && d < f.dateFrom) return false;
      if (f.dateTo && d > f.dateTo) return false;
      if (nama && normName_(r.Nama_Siswa).indexOf(nama) < 0) return false;
      if (f.lulus === 'LULUS' && num_(r.Score, 0) < kkm) return false;
      if (f.lulus === 'BELUM' && num_(r.Score, 0) >= kkm) return false;
      return true;
    });
    return rows.map(r => {
      const final = isFinal_(String(r.Status)); const score = num_(r.Score, 0);
      return {
        sid: String(r.Session_ID), ujianId: String(r.Ujian_ID), ujian: exams[r.Ujian_ID] ? exams[r.Ujian_ID].nama : String(r.Ujian_ID), nama: String(r.Nama_Siswa), kelas: String(r.Kelas), kelasId: String(r.Kelas_ID), mapel: String(r.Mapel), mapelId: String(r.Mapel_ID),
        mulai: toMs_(r.Start_Time), selesai: toMs_(r.End_Time), tanggal: fmt_(r.Start_Time, 'dd/MM/yyyy HH:mm'), sesiStatus: String(r.Status), sesiLabel: STATUS_LABEL[r.Status] || String(r.Status),
        pelanggaran: num_(r.Violation_Count, 0), benar: num_(r.Correct, 0), salah: num_(r.Wrong, 0), kosong: num_(r.Unanswered, 0), total: num_(r.Total_Soal, 0), nilai: final ? score : null, status: final ? (score >= kkm ? 'LULUS' : 'BELUM LULUS') : '-'
      };
    }).sort((a, b) => b.mulai - a.mulai);
  }
  function summarize_(items) {
    const done = items.filter(x => x.nilai !== null); const vals = done.map(x => x.nilai);
    return { jumlah: done.length, tertinggi: vals.length ? Math.max.apply(null, vals) : 0, terendah: vals.length ? Math.min.apply(null, vals) : 0, rataRata: vals.length ? round2_(vals.reduce((a, b) => a + b, 0) / vals.length) : 0, lulus: done.filter(x => x.status === 'LULUS').length, belumLulus: done.filter(x => x.status === 'BELUM LULUS').length, kkm: cfgNum_('KKM', 75) };
  }
  const getResults = (token, f, page, pageSize) => adminApi_(token, async () => {
    const all = await filteredSessions_(Object.assign({}, f, { finishedOnly: true }));
    const size = Math.min(200, Math.max(10, num_(pageSize, 50)));
    const p = Math.max(1, num_(page, 1));
    return { items: all.slice((p - 1) * size, p * size).map((x, i) => Object.assign(x, { no: (p - 1) * size + i + 1 })), total: all.length, page: p, pageSize: size, pages: Math.max(1, Math.ceil(all.length / size)), summary: summarize_(all) };
  });
  const getStatistics = (token, f) => adminApi_(token, async () => {
    const all = await filteredSessions_(Object.assign({}, f, { finishedOnly: true }));
    const byMapel = {}; all.forEach(x => { (byMapel[x.mapelId] = byMapel[x.mapelId] || { mapel: x.mapel, items: [] }).items.push(x); });
    return { overall: summarize_(all), perMapel: Object.keys(byMapel).map(k => Object.assign({ mapelId: k, mapel: byMapel[k].mapel }, summarize_(byMapel[k].items))) };
  });
  async function classRecap_(f) {
    f = f || {};
    if (!f.kelasId) throw new AppError('Pilih kelas terlebih dahulu.', 'VALIDATION');
    const kelas = (await cachedObjects_(SHEET.KELAS)).find(k => k.Kelas_ID === f.kelasId);
    const items = await filteredSessions_({ kelasId: f.kelasId, ujianId: f.ujianId, dateFrom: f.dateFrom, dateTo: f.dateTo, finishedOnly: true });
    const mapelList = (await cachedObjects_(SHEET.MAPEL)).filter(m => String(m.Status || 'AKTIF').toUpperCase() === 'AKTIF' || items.some(x => x.mapelId === m.Mapel_ID)).map(m => ({ id: m.Mapel_ID, nama: m.Nama_Mapel, kode: m.Kode_Mapel || m.Nama_Mapel }));
    const students = {};
    items.slice().sort((a, b) => a.mulai - b.mulai).forEach(x => { const key = normName_(x.nama); const s = students[key] || (students[key] = { nama: x.nama, scores: {} }); s.scores[x.mapelId] = x.nilai; });
    const rows = Object.keys(students).sort().map((k, i) => { const s = students[k]; const vals = mapelList.map(m => s.scores[m.id]).filter(v => v !== undefined && v !== null); return { no: i + 1, nama: s.nama, scores: mapelList.map(m => (s.scores[m.id] === undefined ? null : s.scores[m.id])), rata: vals.length ? round2_(vals.reduce((a, b) => a + b, 0) / vals.length) : null }; });
    return { kelas: kelas ? kelas.Nama_Kelas : f.kelasId, mapel: mapelList, rows };
  }
  const getClassRecap = (token, f) => adminApi_(token, () => classRecap_(f));
  const getParticipants = (token, f, page) => adminApi_(token, async () => {
    f = f || {};
    const now = Date.now();
    const exams = {}; (await allExams_()).forEach(e => { exams[e.id] = e; });
    const nama = normName_(f.nama);
    let list = (await readObjects_(SHEET.PESERTA)).filter(o => o.Session_ID !== '').map(o => {
      const s = sessionFromObj_(o); const answered = Object.keys(s.answers || {}).length; const total = s.total || s.assigned.length; const expired = !isFinal_(s.status) && now > s.deadline;
      return { sid: s.sid, nama: s.nama, kelas: s.kelas, kelasId: s.kelasId, mapel: s.mapel, ujianId: s.ujianId, ujian: exams[s.ujianId] ? exams[s.ujianId].nama : s.ujianId, status: s.status, statusLabel: expired ? 'Waktu habis' : (STATUS_LABEL[s.status] || s.status), mulai: fmt_(s.start, 'dd/MM/yyyy HH:mm'), mulaiMs: s.start, sisaMenit: isFinal_(s.status) ? 0 : Math.max(0, Math.ceil((s.deadline - now) / 60000)), answered, total, vc: s.vc, nilai: isFinal_(s.status) ? s.score : null, lastSaved: fmt_(o.Last_Saved, 'HH:mm:ss'), retakeAllowed: String(o.Name_Key).indexOf('#R') >= 0 };
    });
    if (f.ujianId) list = list.filter(x => x.ujianId === f.ujianId);
    if (f.kelasId) list = list.filter(x => x.kelasId === f.kelasId);
    if (f.status === 'BERJALAN') list = list.filter(x => !isFinal_(x.status)); else if (f.status) list = list.filter(x => x.status === f.status);
    if (nama) list = list.filter(x => normName_(x.nama).indexOf(nama) >= 0);
    list.sort((a, b) => b.mulaiMs - a.mulaiMs);
    const size = 30; const p = Math.max(1, num_(page, 1));
    return { items: list.slice((p - 1) * size, p * size), total: list.length, page: p, pages: Math.max(1, Math.ceil(list.length / size)), running: list.filter(x => !isFinal_(x.status)).length };
  });
  const getSessionDetail = (token, sid) => adminApi_(token, async () => {
    const s = await loadSession_(sid);
    await syncStatus_(s);
    const r = await computeScore_(s);
    const map = {}; (await bankAll_(s.mapelId)).forEach(q => { map[q.id] = q; });
    const violations = [];
    for (const row of await findRows_(SHEET.PELANGGARAN, 'Session_ID', s.sid)) { const o = await readRowObj_(SHEET.PELANGGARAN, row); violations.push({ waktu: fmt_(o.Timestamp, 'HH:mm:ss'), jenis: o.Jenis_Pelanggaran, detail: o.Detail, severity: o.Severity }); }
    const ex = await examById_(s.ujianId);
    return {
      sid: s.sid, nama: s.nama, kelas: s.kelas, mapel: s.mapel, ujian: ex ? ex.nama : s.ujianId, status: s.status, statusLabel: STATUS_LABEL[s.status] || s.status,
      mulai: fmt_(s.start, 'dd/MM/yyyy HH:mm:ss'), selesai: s.end ? fmt_(s.end, 'dd/MM/yyyy HH:mm:ss') : '-', batas: fmt_(s.deadline, 'dd/MM/yyyy HH:mm:ss'),
      jeda: s.pauseCount ? s.pauseCount + '× · ' + fmtDur_(s.pausedMs) + ' (waktu dikembalikan)' : '-',
      score: isFinal_(s.status) ? s.score : r.score, correct: r.correct, wrong: r.wrong, unanswered: r.unanswered, total: r.total, provisional: !isFinal_(s.status),
      answers: r.details.map(d => ({ no: d.Nomor_Soal, id: d.Soal_ID, text: map[d.Soal_ID] ? map[d.Soal_ID].text : '(soal dihapus)', jawab: d.Jawaban_Siswa, kunci: d.Jawaban_Benar, benar: d.Is_Correct })), violations
    };
  });
  const adminForceSubmit = (token, sid) => adminApi_(token, async () => {
    const s = await loadSession_(sid); await syncStatus_(s);
    if (isFinal_(s.status)) throw new AppError('Sesi sudah selesai.', 'VALIDATION');
    await finalizeSession_(s, SESSION_STATUS.SUBMITTED); await logActivity_('ADMIN', 'PAKSA_SELESAI', s.sid + ' · ' + s.nama); return { status: s.status, score: s.score };
  });
  /** Izin pindah perangkat: satu sesi (15 menit) atau semua sesi berjalan sesuai filter (60 menit, mis. setelah listrik padam). */
  const adminAllowDevice = (token, sid) => adminApi_(token, async () => {
    const s = await loadSession_(sid); await syncStatus_(s);
    if (isFinal_(s.status)) throw new AppError('Sesi sudah selesai.', 'VALIDATION');
    const rec = await deviceRec_(s.sid);
    if (!rec || !rec.h) throw new AppError('Sesi ini tidak terkunci ke perangkat, jadi tidak perlu izin.', 'VALIDATION');
    await kvSet_('DEV_' + s.sid, JSON.stringify({ h: rec.h, open: Date.now() + 15 * 60000 }), Date.now() + DEV_TTL_MS);
    await logActivity_('ADMIN', 'IZIN_PINDAH_PERANGKAT', s.sid + ' · ' + s.nama); return { minutes: 15 };
  });
  const adminAllowDeviceAll = (token, f) => adminApi_(token, async () => {
    f = f || {};
    if (!f.ujianId && !f.kelasId) throw new AppError('Pilih ujian atau kelas dahulu.', 'VALIDATION');
    const rows = (await readColumns_(SHEET.PESERTA, ['Session_ID', 'Ujian_ID', 'Kelas_ID'], 'status=not.in.(' + FINAL_STATUSES.join(',') + ')'))
      .filter(r => (!f.ujianId || String(r.Ujian_ID) === String(f.ujianId)) && (!f.kelasId || String(r.Kelas_ID) === String(f.kelasId)));
    let n = 0;
    for (const r of rows) {
      const rec = await deviceRec_(String(r.Session_ID)); if (!rec || !rec.h) continue;
      await kvSet_('DEV_' + r.Session_ID, JSON.stringify({ h: rec.h, open: Date.now() + 60 * 60000 }), Date.now() + DEV_TTL_MS); n++;
    }
    await logActivity_('ADMIN', 'IZIN_PINDAH_PERANGKAT', n + ' sesi sekaligus'); return { opened: n, minutes: 60 };
  });
  const adminAllowRetake = (token, sid) => adminApi_(token, async () => {
    const s = await loadSession_(sid); await syncStatus_(s);
    if (!isFinal_(s.status)) throw new AppError('Selesaikan sesi ini terlebih dahulu (Paksa Selesai) sebelum mengizinkan mengulang.', 'VALIDATION');
    const o = await readRowObj_(SHEET.PESERTA, s.row); const key = String(o.Name_Key);
    if (key.indexOf('#R') >= 0) return true;
    await updateRow_(SHEET.PESERTA, s.row, { Name_Key: key + '#R' + Date.now() }); await logActivity_('ADMIN', 'IZINKAN_ULANG', s.sid + ' · ' + s.nama); return true;
  });
  async function filteredViolations_(f) {
    f = f || {};
    const sessions = {}; (await readColumns_(SHEET.PESERTA, ['Session_ID', 'Ujian_ID', 'Kelas', 'Mapel', 'Kelas_ID'])).forEach(r => { sessions[r.Session_ID] = r; });
    const exams = {}; (await allExams_()).forEach(e => { exams[e.id] = e.nama; });
    const nama = normName_(f.nama);
    return (await readObjects_(SHEET.PELANGGARAN)).filter(o => o.Violation_ID !== '').map(o => {
      const s = sessions[o.Session_ID] || {};
      return { id: o.Violation_ID, sid: o.Session_ID, nama: o.Nama_Siswa, jenis: o.Jenis_Pelanggaran, label: (VIOLATION_TYPES[o.Jenis_Pelanggaran] || {}).label || o.Jenis_Pelanggaran, waktu: fmt_(o.Timestamp, 'dd/MM/yyyy HH:mm:ss'), ms: toMs_(o.Timestamp), tgl: fmt_(o.Timestamp, 'yyyy-MM-dd'), detail: o.Detail, severity: o.Severity, kelas: s.Kelas || '', kelasId: s.Kelas_ID || '', mapel: s.Mapel || '', ujianId: s.Ujian_ID || '', ujian: exams[s.Ujian_ID] || '' };
    }).filter(v => (!f.ujianId || v.ujianId === f.ujianId) && (!f.kelasId || v.kelasId === f.kelasId) && (!f.jenis || v.jenis === f.jenis) && (!nama || normName_(v.nama).indexOf(nama) >= 0) && (!f.dateFrom || v.tgl >= f.dateFrom) && (!f.dateTo || v.tgl <= f.dateTo)).sort((a, b) => b.ms - a.ms);
  }
  const getViolations = (token, f, page) => adminApi_(token, async () => {
    const all = await filteredViolations_(f); const size = 40; const p = Math.max(1, num_(page, 1));
    return { items: all.slice((p - 1) * size, p * size), total: all.length, page: p, pages: Math.max(1, Math.ceil(all.length / size)), types: Object.keys(VIOLATION_TYPES).map(k => ({ id: k, label: VIOLATION_TYPES[k].label })) };
  });

  /* ============================================================ Siswa */
  const STUDENT_IMPORT_HEADERS = ['No', 'Nama_Siswa', 'Kelas', 'NISN'];
  const STUDENT_HEADER_ALIASES = { no: 'No', nomor: 'No', no_urut: 'No', nama_siswa: 'Nama_Siswa', namasiswa: 'Nama_Siswa', nama: 'Nama_Siswa', nama_lengkap: 'Nama_Siswa', nama_peserta_didik: 'Nama_Siswa', nama_peserta: 'Nama_Siswa', nama_pd: 'Nama_Siswa', kelas: 'Kelas', nama_kelas: 'Kelas', kelas_id: 'Kelas', rombel: 'Kelas', nama_rombel: 'Kelas', rombongan_belajar: 'Kelas', rombel_saat_ini: 'Kelas', nisn: 'NISN' };
  function studentHeaderKey_(k) { const nk = String(k == null ? '' : k).trim().replace(/[\s.]+/g, '_').replace(/_+$/, '').toLowerCase(); if (STUDENT_HEADER_ALIASES[nk]) return STUDENT_HEADER_ALIASES[nk]; if (/^rombel/.test(nk)) return 'Kelas'; return ''; }
  async function studentIdGen_() {
    const hw = await props_.get('SISWA_SEQ'); const re = /^SIS-(\d+)$/; let max = Number(hw) || 0;
    const scan = v => { const m = String(v || '').match(re); if (m) max = Math.max(max, Number(m[1])); };
    if (hw == null) (await readColumns_(SHEET.PESERTA, ['Siswa_ID'])).forEach(r => scan(r.Siswa_ID));
    (await readObjects_(SHEET.SISWA)).forEach(o => scan(o.Siswa_ID));
    return { next: () => { max += 1; return 'SIS-' + String(max).padStart(4, '0'); }, commit: () => props_.set({ SISWA_SEQ: String(max) }) };
  }
  async function reserveStudentIds_(ids) {
    const before = Number(await props_.get('SISWA_SEQ')) || 0; let max = before;
    (ids || []).forEach(v => { const m = String(v || '').match(/^SIS-(\d+)$/); if (m) max = Math.max(max, Number(m[1])); });
    if (max > before || (await props_.get('SISWA_SEQ')) == null) await props_.set({ SISWA_SEQ: String(max) });
  }
  const isActive_ = o => String(o.Status || 'AKTIF').toUpperCase() === 'AKTIF';
  const rosterAll_ = () => cachedObjects_(SHEET.SISWA);
  async function rosterActive_(kelasId) { return (await rosterAll_()).filter(s => String(s.Kelas_ID) === String(kelasId) && isActive_(s)); }
  async function rosterForClasses_(kelasIds) {
    const want = {}; kelasIds.forEach(id => { want[id] = true; }); const out = {};
    (await rosterAll_()).forEach(s => { if (!want[s.Kelas_ID] || !isActive_(s)) return; (out[s.Kelas_ID] = out[s.Kelas_ID] || []).push([String(s.Siswa_ID), String(s.Nama_Siswa)]); });
    Object.keys(out).forEach(k => out[k].sort((a, b) => a[1].localeCompare(b[1], 'id', { sensitivity: 'base' })));
    return out;
  }
  function cleanRosterName_(s) {
    const n = String(s == null ? '' : s).replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim();
    if (n.length < 2) throw new AppError('Nama siswa minimal 2 huruf.', 'VALIDATION');
    if (n.length > 80) throw new AppError('Nama siswa maksimal 80 karakter.', 'VALIDATION');
    if (!/^[\p{L}\p{M}][\p{L}\p{M}' .,\-]*$/u.test(n)) throw new AppError('Nama hanya boleh berisi huruf, spasi, titik, koma, tanda petik, atau tanda hubung.', 'VALIDATION');
    return n;
  }
  function cleanNisn_(s) {
    let n = String(s == null ? '' : s).replace(/[\s\-]/g, '').replace(/^'/, '');
    if (/^\d+\.0+$/.test(n)) n = n.replace(/\.0+$/, '');
    if (!n) return '';
    if (!/^\d+$/.test(n)) throw new AppError('NISN hanya boleh berisi angka.', 'VALIDATION');
    if (n.length >= 7 && n.length < 10) n = n.padStart(10, '0');
    if (n.length !== 10) throw new AppError('NISN harus 10 digit angka (tertulis ' + n.length + ' digit).', 'VALIDATION');
    return n;
  }
  function studentView_(s, kelasById) { const k = kelasById[s.Kelas_ID]; return { id: String(s.Siswa_ID), nama: String(s.Nama_Siswa), kelasId: String(s.Kelas_ID), kelas: k ? String(k.Nama_Kelas) : String(s.Kelas_ID), nisn: String(s.NISN || ''), status: String(s.Status || 'AKTIF').toUpperCase() }; }
  const getStudents = (token, f) => adminApi_(token, async () => {
    f = f || {};
    const refs = await refMaps_(); const q = normName_(f.q || ''); const all = await rosterAll_();
    const counts = {}; all.forEach(s => { counts[s.Kelas_ID] = (counts[s.Kelas_ID] || 0) + 1; });
    let list = all.filter(s => (!f.kelasId || String(s.Kelas_ID) === String(f.kelasId)) && (!f.status || String(s.Status || 'AKTIF').toUpperCase() === f.status) && (!q || normName_(s.Nama_Siswa).indexOf(q) >= 0 || String(s.NISN || '').indexOf(String(f.q).trim()) >= 0));
    const kn = id => (refs.kelasById[id] ? String(refs.kelasById[id].Nama_Kelas) : String(id));
    list.sort((a, b) => kn(a.Kelas_ID).localeCompare(kn(b.Kelas_ID), 'id', { numeric: true }) || String(a.Nama_Siswa).localeCompare(String(b.Nama_Siswa), 'id', { sensitivity: 'base' }));
    const size = Math.max(10, Math.min(200, num_(f.pageSize, 50))); const pages = Math.max(1, Math.ceil(list.length / size)); const page = Math.min(pages, Math.max(1, num_(f.page, 1)));
    return { items: list.slice((page - 1) * size, page * size).map(s => studentView_(s, refs.kelasById)), total: list.length, all: all.length, page, pages, pageSize: size, counts };
  });
  const saveStudent = (token, d) => adminApi_(token, () => withLock_(async () => {
    d = d || {};
    const refs = await refMaps_(); const nama = cleanRosterName_(d.nama); const kelasId = String(d.kelasId || '');
    if (!refs.kelasById[kelasId]) throw new AppError('Pilih kelas yang valid.', 'VALIDATION');
    const nisn = cleanNisn_(d.nisn); const status = String(d.status || 'AKTIF').toUpperCase() === 'NONAKTIF' ? 'NONAKTIF' : 'AKTIF';
    clearMemo_();
    const all = await readObjects_(SHEET.SISWA); const id = String(d.id || '');
    const dup = all.find(s => String(s.Siswa_ID) !== id && String(s.Kelas_ID) === kelasId && normName_(s.Nama_Siswa) === normName_(nama));
    if (dup) throw new AppError('Nama "' + nama + '" sudah ada di kelas ' + refs.kelasById[kelasId].Nama_Kelas + '. Tambahkan inisial agar berbeda.', 'DUPLICATE');
    if (nisn) { const dn = all.find(s => String(s.Siswa_ID) !== id && String(s.NISN || '') === nisn); if (dn) throw new AppError('NISN ' + nisn + ' sudah dipakai oleh ' + dn.Nama_Siswa + '.', 'DUPLICATE'); }
    const now = new Date();
    if (id) { const cur = all.find(s => String(s.Siswa_ID) === id); if (!cur) throw new AppError('Data siswa tidak ditemukan.', 'NOT_FOUND'); await updateRow_(SHEET.SISWA, cur._row, { Nama_Siswa: nama, Kelas_ID: kelasId, NISN: nisn, Status: status, Updated_At: now }); await logActivity_('ADMIN', 'UBAH_SISWA', id + ' · ' + nama); return { id }; }
    const gen = await studentIdGen_(); const newId = gen.next(); await gen.commit();
    await appendObjectAtomic_(SHEET.SISWA, { Siswa_ID: newId, Nama_Siswa: nama, Kelas_ID: kelasId, NISN: nisn, Status: status, Created_At: now, Updated_At: now });
    await logActivity_('ADMIN', 'TAMBAH_SISWA', newId + ' · ' + nama); return { id: newId };
  }));
  const deleteStudent = (token, id) => adminApi_(token, async () => {
    const row = await findRow_(SHEET.SISWA, 'Siswa_ID', id);
    if (!row) throw new AppError('Data siswa tidak ditemukan.', 'NOT_FOUND');
    await withLock_(async () => reserveStudentIds_((await rosterAll_()).map(x => x.Siswa_ID).concat([id])));
    await deleteRow_(SHEET.SISWA, row); await logActivity_('ADMIN', 'HAPUS_SISWA', id); return true;
  });
  const deleteStudentsByClass = (token, kelasId) => adminApi_(token, async () => {
    const n = (await rosterAll_()).filter(s => String(s.Kelas_ID) === String(kelasId)).length;
    if (!n) throw new AppError('Tidak ada data siswa di kelas ini.', 'NOT_FOUND');
    await withLock_(async () => reserveStudentIds_((await rosterAll_()).map(x => x.Siswa_ID)));
    await deleteWhere_(SHEET.SISWA, 'Kelas_ID', kelasId); await logActivity_('ADMIN', 'HAPUS_SISWA_KELAS', kelasId + ' · ' + n + ' siswa'); return { deleted: n };
  });
  const getStudentImportTemplate = (token) => adminApi_(token, async () => {
    const k = await activeKelas_(); const k1 = k.length ? k[0].Nama_Kelas : 'XI TJKT 1'; const k2 = k.length > 1 ? k[1].Nama_Kelas : k1;
    return { headers: STUDENT_IMPORT_HEADERS, rows: [[1, 'Ahmad Fauzi', k1, '0071234561'], [2, 'Bunga Lestari', k1, '0071234562'], [3, 'Muhammad Rizki A.', k2, '']], kelas: k.map(x => x.Nama_Kelas),
      notes: ['Satu baris = satu siswa. Kolom wajib: Nama_Siswa dan Kelas. Kolom NISN (10 digit) boleh dikosongkan.', 'Kolom Kelas: tulis nama kelas persis seperti di menu Kelas, mis. "' + k1 + '".', 'Kolom Kelas boleh dikosongkan bila Anda memilih "Kelas tujuan" saat import.', 'Nama yang sama dalam satu kelas tidak boleh ganda — tambahkan inisial.', 'Siswa yang sudah ada (nama & kelas sama) otomatis dilewati.', 'NISN ditulis sebagai teks agar angka 0 di depan tidak hilang.', 'Judul kolom dari ekspor Dapodik juga dikenali: Nama, Rombel / Rombel Saat Ini, NISN.'], aliases: STUDENT_HEADER_ALIASES };
  });
  function normStudentRowKeys_(r) { const out = {}; Object.keys(r || {}).forEach(k => { const h = studentHeaderKey_(k); if (h && (out[h] == null || String(out[h]).trim() === '')) out[h] = r[k]; }); return out; }
  async function validateStudentRows_(rows, defaultKelasId) {
    if (!Array.isArray(rows)) throw new AppError('Data import tidak valid.', 'VALIDATION');
    if (rows.length > 3000) throw new AppError('Maksimal 3.000 siswa per sekali import.', 'VALIDATION');
    const refs = await refMaps_(); const def = defaultKelasId && refs.kelasById[defaultKelasId] ? refs.kelasById[defaultKelasId] : null;
    clearMemo_();
    const existing = {}, existingNis = {};
    (await readObjects_(SHEET.SISWA)).forEach(s => { existing[s.Kelas_ID + '|' + normName_(s.Nama_Siswa)] = s.Siswa_ID; if (s.NISN) existingNis[String(s.NISN)] = s.Nama_Siswa; });
    const seen = {}, seenNis = {}; const valid = [], errors = [], skipped = [];
    rows.forEach((raw, i) => {
      const r = normStudentRowKeys_(raw); const line = Math.floor(num_(raw && raw.__row, 0)) || i + 2; const blank = v => String(v == null ? '' : v).trim() === '';
      if (blank(r.Nama_Siswa) && blank(r.Kelas) && blank(r.NISN)) return;
      const errs = []; let nama = '';
      try { nama = cleanRosterName_(r.Nama_Siswa); } catch (e) { errs.push(blank(r.Nama_Siswa) ? 'Nama siswa kosong.' : e.message); }
      let kelas = null; const kt = String(r.Kelas == null ? '' : r.Kelas).trim();
      if (!kt) { if (def) kelas = def; else errs.push('Kelas kosong (atau pilih "Kelas tujuan" sebelum import).'); }
      else { kelas = refs.kelasById[kt] || refs.kelasByName[normName_(kt)] || null; if (!kelas) errs.push('Kelas "' + kt + '" tidak ditemukan di menu Kelas.'); }
      let nisn = ''; try { nisn = cleanNisn_(r.NISN); } catch (e) { errs.push(e.message); }
      if (!errs.length) {
        const key = kelas.Kelas_ID + '|' + normName_(nama);
        if (existing[key]) { skipped.push({ row: line, messages: [nama + ' sudah ada di ' + kelas.Nama_Kelas + ' — dilewati.'] }); return; }
        if (seen[key]) errs.push('Nama ganda dengan baris ' + seen[key] + ' di kelas yang sama. Tambahkan inisial agar berbeda.');
        else if (nisn && existingNis[nisn]) errs.push('NISN ' + nisn + ' sudah dipakai oleh ' + existingNis[nisn] + '.');
        else if (nisn && seenNis[nisn]) errs.push('NISN ' + nisn + ' ganda dengan baris ' + seenNis[nisn] + '.');
        else { seen[key] = line; if (nisn) seenNis[nisn] = line; }
      }
      if (errs.length) errors.push({ row: line, messages: errs });
      else valid.push({ line, data: { Nama_Siswa: nama, Kelas_ID: kelas.Kelas_ID, NISN: nisn }, kelas: kelas.Nama_Kelas });
    });
    return { valid, errors, skipped, total: valid.length + errors.length + skipped.length };
  }
  const validateStudentImport = (token, rows, defaultKelasId) => adminApi_(token, async () => {
    const r = await validateStudentRows_(rows, defaultKelasId); const perKelas = {}; r.valid.forEach(v => { perKelas[v.kelas] = (perKelas[v.kelas] || 0) + 1; });
    return { total: r.total, validCount: r.valid.length, invalidCount: r.errors.length, skippedCount: r.skipped.length, errors: r.errors.slice(0, 300), skipped: r.skipped.slice(0, 100), perKelas: Object.keys(perKelas).sort().map(k => ({ kelas: k, n: perKelas[k] })), preview: r.valid.slice(0, 200).map(v => ({ line: v.line, nama: v.data.Nama_Siswa, kelas: v.kelas, nisn: v.data.NISN })) };
  });
  const importStudents = (token, rows, defaultKelasId) => adminApi_(token, async () => {
    const n = await withLock_(async () => {
      const r = await validateStudentRows_(rows, defaultKelasId);
      if (!r.valid.length) throw new AppError('Tidak ada data siswa baru yang valid untuk diimport.', 'VALIDATION');
      const gen = await studentIdGen_(); const now = new Date();
      const add = r.valid.map(v => Object.assign({ Siswa_ID: gen.next(), Status: 'AKTIF', Created_At: now, Updated_At: now }, v.data));
      await gen.commit(); await appendObjects_(SHEET.SISWA, add);
      return { imported: r.valid.length, invalid: r.errors.length, skipped: r.skipped.length };
    }, 30000);
    await logActivity_('ADMIN', 'IMPORT_SISWA', n.imported + ' siswa diimport, ' + n.skipped + ' sudah ada, ' + n.invalid + ' bermasalah');
    return n;
  });

  /* ============================================================ Import bank soal */
  const IMPORT_HEADERS = ['No', 'Mapel', 'Kelas', 'Kategori', 'Tipe_Soal', 'Pertanyaan', 'Gambar_URL', 'Pilihan_A', 'Pilihan_B', 'Pilihan_C', 'Pilihan_D', 'Pilihan_E', 'Jawaban_Benar', 'Bobot', 'Pembahasan'];
  const getImportTemplate = (token) => adminApi_(token, async () => {
    const m = await activeMapel_(); const k = await activeKelas_(); const mapel = m.length ? m[0].Nama_Mapel : 'Administrasi Sistem Jaringan'; const tingkat = k.length ? String(k[0].Nama_Kelas).replace(/\s+\d+$/, '') : 'XI TJKT';
    return { headers: IMPORT_HEADERS, rows: [[1, mapel, tingkat, 'DNS', 'Pilihan Ganda', 'Apa fungsi utama DNS?', '', 'Menerjemahkan nama domain menjadi alamat IP', 'Mengirim email', 'Memberikan alamat IP otomatis', 'Menyimpan halaman web', 'Mengenkripsi data', 'A', 1, 'DNS menerjemahkan nama domain ke alamat IP.'], [2, mapel, tingkat, 'Topologi', 'Pilihan Ganda Bergambar', 'Perhatikan gambar. Topologi jaringan pada gambar adalah ...', 'https://drive.google.com/file/d/ID_FILE_GAMBAR/view', 'Bus', 'Ring', 'Star', 'Mesh', '', 'C', 1, 'Semua perangkat terhubung ke satu titik pusat (switch).'], [3, mapel, 'SEMUA', 'Layanan', 'Benar/Salah', 'Port default HTTPS adalah 443.', '', 'Benar', 'Salah', '', '', '', 'Benar', 1, 'HTTPS menggunakan port TCP 443.']],
      notes: ['Kolom Mapel: isi nama atau kode mata pelajaran persis seperti di menu Mata Pelajaran.', 'Kolom Kelas: nama kelas (XI TJKT 1), beberapa kelas dipisah koma, awalan tingkat/jurusan (XI TJKT = semua kelas XI TJKT), atau SEMUA.', 'Tipe_Soal: Pilihan Ganda | Pilihan Ganda Bergambar | Benar/Salah.', 'Jawaban_Benar: huruf A–E. Untuk Benar/Salah isi "Benar" atau "Salah".', 'Gambar_URL: link https (termasuk link Google Drive yang dibagikan "Siapa saja yang memiliki link").', 'Bobot: angka (default 1). Pembahasan: opsional.'] };
  });
  function resolveKelasIds_(text, refs) {
    const s = String(text || '').trim(); if (!s || /^(semua|all|\*)$/i.test(s)) return { ids: ['ALL'], errors: [] };
    const ids = []; const errors = [];
    s.split(/[,;]/).map(x => x.trim()).filter(Boolean).forEach(tok => {
      const key = normName_(tok);
      if (refs.kelasById[tok]) { ids.push(tok); return; }
      if (refs.kelasByName[key]) { ids.push(refs.kelasByName[key].Kelas_ID); return; }
      const pref = refs.kelas.filter(k => normName_(k.Nama_Kelas).indexOf(key + ' ') === 0 || normName_(k.Nama_Kelas) === key);
      if (pref.length) pref.forEach(k => ids.push(k.Kelas_ID)); else errors.push('Kelas "' + tok + '" tidak ditemukan.');
    });
    return { ids: Array.from(new Set(ids)), errors };
  }
  function normRowKeys_(r) { const out = {}; Object.keys(r || {}).forEach(k => { const nk = String(k).trim().replace(/\s+/g, '_').toLowerCase(); const match = IMPORT_HEADERS.find(h => h.toLowerCase() === nk); if (match) out[match] = r[k]; }); return out; }
  async function validateImportRows_(rows, checkImages) {
    if (!Array.isArray(rows)) throw new AppError('Data import tidak valid.', 'VALIDATION');
    if (rows.length > 2000) throw new AppError('Maksimal 2.000 soal per sekali import.', 'VALIDATION');
    const refs = await refMaps_(); const existing = {};
    (await readObjects_(SHEET.BANK)).forEach(o => { existing[o.Mapel_ID + '|' + normName_(o.Pertanyaan)] = o.Soal_ID; });
    const seen = {}; const valid = []; const errors = [];
    rows.forEach((raw, i) => {
      const r = normRowKeys_(raw); const line = i + 2;
      if (IMPORT_HEADERS.every(h => h === 'No' || String(r[h] == null ? '' : r[h]).trim() === '')) return;
      const errs = []; const mapel = refs.mapelByName[normName_(r.Mapel)];
      if (!mapel) errs.push('Mapel "' + str_(r.Mapel) + '" tidak ditemukan.');
      const kel = resolveKelasIds_(r.Kelas, refs); errs.push.apply(errs, kel.errors);
      const v = validateQuestionData_({ Mapel_ID: mapel ? mapel.Mapel_ID : '', _kelasIds: kel.ids, Kategori: r.Kategori, Tipe_Soal: r.Tipe_Soal, Pertanyaan: r.Pertanyaan, Gambar_URL: r.Gambar_URL, Pilihan_A: r.Pilihan_A, Pilihan_B: r.Pilihan_B, Pilihan_C: r.Pilihan_C, Pilihan_D: r.Pilihan_D, Pilihan_E: r.Pilihan_E, Jawaban_Benar: r.Jawaban_Benar, Bobot: r.Bobot, Pembahasan: r.Pembahasan, Status: 'AKTIF' }, refs);
      v.errors.forEach(e => { if (e !== 'Mata pelajaran tidak ditemukan.' && !/^Kelas .* tidak ditemukan\.$/.test(e)) errs.push(e); });
      if (mapel && v.data.Pertanyaan) { const dk = mapel.Mapel_ID + '|' + normName_(v.data.Pertanyaan); if (existing[dk]) errs.push('Soal duplikat — sudah ada di bank soal (' + existing[dk] + ').'); else if (seen[dk]) errs.push('Soal duplikat dengan baris ' + seen[dk] + ' di file ini.'); else seen[dk] = line; }
      if (errs.length) errors.push({ row: line, no: str_(r.No), messages: errs });
      else valid.push({ line, data: v.data, mapel: mapel.Nama_Mapel, kelas: str_(r.Kelas) || 'SEMUA' });
    });
    if (checkImages) await checkImageAccess_(valid, errors);
    errors.sort((a, b) => a.row - b.row);
    return { valid: valid.filter(v => !v.bad), errors, total: valid.length + errors.length };
  }
  async function checkImageAccess_(valid, errors) {
    // Versi Edge Function: gambar Drive diasumsikan OK (tidak bisa cek tanpa Drive); gambar eksternal dicek via fetch.
    const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    const withImg = valid.filter(v => v.data.Gambar_URL && !/^data:image\//i.test(v.data.Gambar_URL) && !driveFileId_(v.data.Gambar_URL));
    const unique = Array.from(new Set(withImg.map(v => v.data.Gambar_URL))).slice(0, 60);
    const status = {};
    await Promise.all(unique.map(async u => {
      try {
        const r = await fetch(u, { method: 'GET' });
        const ct = String(r.headers.get('content-type') || '').toLowerCase();
        if (!r.ok) status[u] = 'Gambar tidak dapat diakses (HTTP ' + r.status + ').';
        else if (ct.indexOf('image/') !== 0) status[u] = 'URL bukan file gambar (' + (ct || 'tipe tidak diketahui') + ').';
        else status[u] = '';
      } catch (e) { status[u] = 'Gambar tidak dapat diakses.'; }
    }));
    withImg.forEach(v => { const msg = status[v.data.Gambar_URL]; if (msg) { v.bad = true; errors.push({ row: v.line, no: '', messages: [msg] }); } });
  }
  const validateQuestionImport = (token, rows, checkImages) => adminApi_(token, async () => {
    const r = await validateImportRows_(rows, checkImages !== false);
    return { total: r.total, validCount: r.valid.length, invalidCount: r.errors.length, errors: r.errors.slice(0, 300), preview: r.valid.slice(0, 100).map(v => ({ line: v.line, mapel: v.mapel, kelas: v.kelas, kategori: v.data.Kategori, tipe: v.data.Tipe_Soal, pertanyaan: v.data.Pertanyaan, gambar: v.data.Gambar_URL, jawaban: v.data.Jawaban_Benar, A: v.data.Pilihan_A, B: v.data.Pilihan_B, C: v.data.Pilihan_C, D: v.data.Pilihan_D, E: v.data.Pilihan_E })) };
  });
  const importQuestions = (token, rows) => adminApi_(token, async () => {
    const r = await validateImportRows_(rows, false);
    if (!r.valid.length) throw new AppError('Tidak ada soal valid untuk diimport.', 'VALIDATION');
    const n = await withLock_(async () => { const next = await nextSeqId_(SHEET.BANK, 'Soal_ID', 'SOAL', 5); const now = new Date(); await appendObjects_(SHEET.BANK, r.valid.map(v => Object.assign({ Soal_ID: next(), Created_At: now, Updated_At: now }, v.data))); return r.valid.length; }, 30000);
    await logActivity_('ADMIN', 'IMPORT_SOAL', n + ' soal diimport, ' + r.errors.length + ' baris dilewati');
    return { imported: n, skipped: r.errors.length };
  });

  /* ============================================================ Export (json + csv) */
  function safeFilePart_(s) { return String(s || '').trim().replace(/[^\w\-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 40); }
  async function buildExportTable_(kind, f) {
    f = f || {};
    const refs = await refMaps_(); const ex = f.ujianId ? await examById_(f.ujianId) : null; const mapel = f.mapelId ? refs.mapelById[f.mapelId] : null; const kelas = f.kelasId ? refs.kelasById[f.kelasId] : null;
    const parts = []; if (kelas) parts.push(kelas.Nama_Kelas); if (mapel) parts.push(mapel.Kode_Mapel || mapel.Nama_Mapel); if (ex) parts.push(ex.nama);
    const filterText = [kelas ? 'Kelas: ' + kelas.Nama_Kelas : '', mapel ? 'Mapel: ' + mapel.Nama_Mapel : '', ex ? 'Ujian: ' + ex.nama : '', f.dateFrom ? 'Dari: ' + f.dateFrom : '', f.dateTo ? 'Sampai: ' + f.dateTo : '', f.nama ? 'Nama: ' + f.nama : ''].filter(Boolean).join(' · ');
    if (kind === 'kelas') { const r = await classRecap_(f); return { title: 'Rekap Nilai Kelas ' + r.kelas, subtitle: filterText, headers: ['No', 'Nama'].concat(r.mapel.map(m => m.kode)).concat(['Rata-rata']), rows: r.rows.map(x => [x.no, x.nama].concat(x.scores.map(v => v === null ? '-' : v)).concat([x.rata === null ? '-' : x.rata])), fileBase: 'Rekap_Kelas_' + safeFilePart_(r.kelas) }; }
    if (kind === 'pelanggaran') { const list = await filteredViolations_(f); return { title: 'Log Pelanggaran Ujian', subtitle: filterText, headers: ['No', 'Waktu', 'Nama', 'Kelas', 'Ujian', 'Jenis', 'Detail', 'Tingkat', 'Session_ID'], rows: list.map((v, i) => [i + 1, v.waktu, v.nama, v.kelas, v.ujian, v.jenis, v.detail, v.severity, v.sid]), fileBase: 'Pelanggaran' + (parts.length ? '_' + parts.map(safeFilePart_).join('_') : '') }; }
    if (kind === 'bank') {
      const list = (await readObjects_(SHEET.BANK)).filter(o => o.Soal_ID !== '' && (!f.mapelId || o.Mapel_ID === f.mapelId));
      return { title: 'Bank Soal', subtitle: filterText, headers: IMPORT_HEADERS.concat(['Soal_ID', 'Status']), rows: list.map((o, i) => { const m = refs.mapelById[o.Mapel_ID]; const kel = parseIds_(o.Kelas_ID).map(id => id === 'ALL' ? 'SEMUA' : (refs.kelasById[id] ? refs.kelasById[id].Nama_Kelas : id)).join(', '); const ans = normalizeType_(o.Tipe_Soal) === 'BS' ? (o.Jawaban_Benar === 'A' ? 'Benar' : 'Salah') : o.Jawaban_Benar; return [i + 1, m ? m.Nama_Mapel : o.Mapel_ID, kel, o.Kategori, o.Tipe_Soal, o.Pertanyaan, o.Gambar_URL, o.Pilihan_A, o.Pilihan_B, o.Pilihan_C, o.Pilihan_D, o.Pilihan_E, ans, o.Bobot, o.Pembahasan, o.Soal_ID, o.Status]; }), fileBase: 'Bank_Soal' + (mapel ? '_' + safeFilePart_(mapel.Kode_Mapel || mapel.Nama_Mapel) : '') };
    }
    const list = await filteredSessions_(Object.assign({}, f, { finishedOnly: true })); const sum = summarize_(list);
    return { title: 'Rekap Nilai Ujian', subtitle: filterText, summary: 'Peserta: ' + sum.jumlah + ' · Tertinggi: ' + sum.tertinggi + ' · Terendah: ' + sum.terendah + ' · Rata-rata: ' + sum.rataRata + ' · Lulus: ' + sum.lulus + ' · Belum lulus: ' + sum.belumLulus + ' · KKM: ' + sum.kkm, headers: ['No', 'Nama', 'Kelas', 'Mapel', 'Ujian', 'Tanggal', 'Benar', 'Salah', 'Kosong', 'Nilai', 'Status', 'Pelanggaran'], rows: list.map((x, i) => [i + 1, x.nama, x.kelas, x.mapel, x.ujian, x.tanggal, x.benar, x.salah, x.kosong, x.nilai, x.status, x.pelanggaran]), fileBase: 'Rekap_Nilai' + (parts.length ? '_' + parts.map(safeFilePart_).join('_') : '') };
  }
  function toCsv_(headers, rows) {
    const esc = v => { let s = String(v == null ? '' : v); if (/^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    return '﻿' + [headers].concat(rows).map(r => r.map(esc).join(',')).join('\r\n');
  }
  function b64_(str) { if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64'); const bytes = new TextEncoder().encode(str); let bin = ''; bytes.forEach(b => { bin += String.fromCharCode(b); }); return btoa(bin); }
  const exportResults = (token, kind, f, format) => adminApi_(token, async () => {
    const t = await buildExportTable_(kind, f);
    format = String(format || 'json').toLowerCase();
    await logActivity_('ADMIN', 'EXPORT', kind + ' · ' + format + ' · ' + t.rows.length + ' baris');
    if (format === 'json') return { filename: t.fileBase, title: t.title, subtitle: t.subtitle, summary: t.summary || '', headers: t.headers, rows: t.rows };
    if (format === 'csv') { const csv = toCsv_(t.headers, t.rows); return { filename: t.fileBase + '.csv', mimeType: 'text/csv', base64: b64_(csv) }; }
    throw new AppError('Format ekspor ' + format + ' tidak tersedia. Gunakan XLSX atau CSV.', 'VALIDATION');
  });

  /* ============================================================ Daftar dispatch */
  api.register({
    // bank soal
    getQuestionBank, saveQuestion, deleteQuestion, deleteQuestions, setQuestionsStatus, setQuestionsKelas, setQuestionStatus, getBankCount, uploadImage,
    // siswa (alur ujian)
    getStudentBootstrap, getSubjects, getClasses, getActiveExams, startExam, getExamSession, resumeExam, getQuestion, saveAnswersBatch, saveAnswer, submitExam, getStudentResult, calculateResult, logViolation, runAutoClose,
    // admin data
    getAdminRefs, getDashboard, getExams, createExam, updateExam, setExamStatus, deleteExam, saveSubject, deleteSubject, saveClass, deleteClass, getSettings, saveSettings, clearAppCache,
    // hasil
    getResults, getStatistics, getClassRecap, getParticipants, getSessionDetail, adminForceSubmit, adminAllowRetake, adminAllowDevice, adminAllowDeviceAll, getViolations,
    // data siswa
    getStudents, saveStudent, deleteStudent, deleteStudentsByClass, getStudentImportTemplate, validateStudentImport, importStudents,
    // import/export bank soal
    getImportTemplate, validateQuestionImport, importQuestions, exportResults
  });
}

/* ===== Titik masuk Deno (Supabase Edge Function) ===== */
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info', 'Access-Control-Max-Age': '86400' };
const _json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'content-type': 'application/json;charset=utf-8' } });
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return _json({ ok: false, code: 'METHOD', msg: 'Gunakan metode POST.' }, 405);
  let body = {};
  try { body = await req.json(); } catch (_e) { body = {}; }
  const env = { SUPABASE_URL: Deno.env.get('SUPABASE_URL'), SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), APP_PUBLIC_URL: Deno.env.get('APP_PUBLIC_URL') || '', DEVICE_KEY: String((body && body.dk) || '') };
  const api = makeApi({ env, fetch: globalThis.fetch });
  registerAll(api);
  try { return _json(await api.dispatch(String(body.fn || ''), Array.isArray(body.args) ? body.args : [])); }
  catch (_e) { return _json({ ok: false, code: 'SERVER', msg: 'Terjadi kesalahan pada server.' }); }
});
