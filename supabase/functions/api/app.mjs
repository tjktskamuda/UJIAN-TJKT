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
import { createHash, randomUUID } from 'node:crypto';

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
