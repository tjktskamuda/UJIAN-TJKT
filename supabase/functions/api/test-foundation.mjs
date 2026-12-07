// Uji lapisan fondasi Edge Function dengan tiruan PostgREST (tanpa jaringan).
import assert from 'node:assert';
import { createPgMock } from './pgmock.mjs';
import { makeApi } from './app.mjs';

const env = { SUPABASE_URL: 'https://demo.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'eyJdemoService' };
const pg = createPgMock({
  config: [
    { id: 1, setting: 'APP_NAME', value: 'UJIAN TJKT', description: '' },
    { id: 2, setting: 'SCHOOL_NAME', value: 'SMKN 1 Murung Pudak', description: '' },
    { id: 3, setting: 'EFEK_KACA', value: 'OPTIK', description: '' }
  ],
  app_kv: [], log_aktivitas: []
});
// tiap panggilan = makeApi baru (request-scoped), berbagi pgmock yang sama
const api = () => makeApi({ env, fetch: pg.fetch });
const call = (fn, ...args) => api().dispatch(fn, args);

let n = 0; const ok = (c, m) => { assert(c, m); console.log('  ✓ ' + m); n++; };

(async () => {
  // 1. ping
  let r = await call('ping');
  ok(r.ok && r.data.version === '3.0.0', 'ping → versi 3.0.0');

  // 2. config publik
  r = await call('getAppConfig');
  ok(r.ok && r.data.appName === 'UJIAN TJKT' && r.data.glass === 'OPTIK', 'getAppConfig → nama & efek kaca dari DB');

  // 3. fungsi tak dikenal
  r = await call('tidakAda');
  ok(!r.ok && r.code === 'UNKNOWN_FN', 'fungsi tak dikenal ditolak');

  // 4. login salah
  r = await call('adminLogin', 'salahbanget');
  ok(!r.ok && r.code === 'AUTH_FAIL', 'login password salah → AUTH_FAIL');
  ok(pg.tables.app_kv.some(x => x.k === 'ADMIN_HASH'), 'hash admin default dibuat di app_kv');

  // 5. login benar (default admin123)
  r = await call('adminLogin', 'admin123');
  ok(r.ok && /^[A-Za-z0-9]{40,80}$/.test(r.data.token) && r.data.defaultPassword === true, 'login admin123 → token + defaultPassword true');
  const token = r.data.token;

  // 6. checkAdmin
  ok((await call('checkAdmin', token)).ok, 'checkAdmin token valid');
  ok((await call('checkAdmin', 'tokenpalsu')).code === 'AUTH', 'checkAdmin token palsu → AUTH');

  // 7. ganti password
  r = await call('changeAdminPassword', token, 'admin123', 'rahasia12');
  ok(r.ok, 'ganti password berhasil (min 8, ada huruf+angka)');
  ok((await call('changeAdminPassword', token, 'admin123', 'pendek')).code === 'VALIDATION', 'password lama salah / baru lemah ditolak');
  ok((await call('adminLogin', 'admin123')).code === 'AUTH_FAIL', 'password lama tidak berlaku lagi');
  r = await call('adminLogin', 'rahasia12');
  ok(r.ok && r.data.defaultPassword === false, 'login password baru → defaultPassword false');
  const token2 = r.data.token;

  // 8. logout
  ok((await call('adminLogout', token2)).ok, 'logout berhasil');
  ok((await call('checkAdmin', token2)).code === 'AUTH', 'token setelah logout tidak berlaku');

  // 9. withLock_ saling kunci
  const a1 = api(), a2 = api(), a3 = api();
  let release; const held = new Promise(res => (release = res));
  const p1 = a1.ctx.withLock_(async () => { await held; return 'A'; }, 5000);
  await new Promise(r => setTimeout(r, 60));
  let busy = false;
  try { await a2.ctx.withLock_(async () => 'B', 300); } catch (e) { busy = e.code === 'BUSY'; }
  ok(busy, 'kunci kedua menunggu lalu BUSY saat kunci pertama dipegang');
  release(); await p1;
  ok((await a3.ctx.withLock_(async () => 'C', 2000)) === 'C', 'kunci bisa diambil lagi setelah dilepas');

  // 10. login_fail terakumulasi lalu LOCKED
  for (let i = 0; i < 8; i++) await call('adminLogin', 'xx');
  ok((await call('adminLogin', 'rahasia12')).code === 'LOCKED', 'login dikunci setelah 8 gagal');

  console.log('\nSEMUA ' + n + ' UJI FONDASI LULUS');
})().catch(e => { console.error('GAGAL:', e); process.exit(1); });
