// Uji modul fitur (bank soal, alur ujian, hasil) dengan tiruan PostgREST.
import assert from 'node:assert';
import { createPgMock } from './pgmock.mjs';
import { makeApi } from './app.mjs';
import { registerAll } from './features.mjs';

const env = { SUPABASE_URL: 'https://demo.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'eyJdemo' };
const pg = createPgMock({
  config: [
    { id: 1, setting: 'APP_NAME', value: 'UJIAN TJKT' }, { id: 2, setting: 'KKM', value: '75' },
    { id: 3, setting: 'DEFAULT_ACAK_SOAL', value: 'TRUE' }, { id: 4, setting: 'AUTO_SUBMIT', value: 'TRUE' }
  ],
  mapel: [{ _row: 1, mapel_id: 'MPL-001', nama_mapel: 'Produktif TJKT', kode_mapel: 'TJKT', status: 'AKTIF', created_at: '2026-01-01T00:00:00Z' }],
  kelas: [
    { _row: 1, kelas_id: 'KLS-001', nama_kelas: 'XI TJKT 1', jurusan: 'TJKT', tingkat: 'XI', status: 'AKTIF' },
    { _row: 2, kelas_id: 'KLS-002', nama_kelas: 'XI TJKT 2', jurusan: 'TJKT', tingkat: 'XI', status: 'AKTIF' }
  ],
  siswa: [],
  bank_soal: Array.from({ length: 6 }, (_, i) => ({
    _row: i + 1, soal_id: 'SOAL-' + String(i + 1).padStart(5, '0'), mapel_id: 'MPL-001', kelas_id: 'KLS-001',
    kategori: 'Jaringan', tipe_soal: 'Pilihan Ganda', pertanyaan: 'Soal nomor ' + (i + 1) + '?',
    pilihan_a: 'Benar', pilihan_b: 'Salah B', pilihan_c: 'Salah C', pilihan_d: 'Salah D', pilihan_e: '',
    jawaban_benar: 'A', bobot: 1, status: 'AKTIF', created_at: '2026-01-02T00:00:00Z'
  })),
  ujian: [{ _row: 1, ujian_id: 'UJN-001', nama_ujian: 'UH Jaringan', mapel_id: 'MPL-001', kelas_id: 'KLS-001', jumlah_soal: 5, durasi_menit: 60, acak_soal: true, acak_pilihan: false, status: 'AKTIF', mode: 'UJIAN', tampilan_hasil: 'NILAI', created_at: '2026-01-03T00:00:00Z' }],
  peserta_ujian: [], jawaban: [], pelanggaran: [], log_aktivitas: [], app_kv: []
});
const api = () => { const a = makeApi({ env, fetch: pg.fetch }); registerAll(a); return a; };
const call = (fn, ...args) => api().dispatch(fn, args);
let n = 0; const ok = (c, m) => { assert(c, m); console.log('  ✓ ' + m); n++; };
const D = r => { if (!r.ok) throw new Error('gagal: ' + r.code + ' ' + r.msg); return r.data; };

(async () => {
  // ---- admin ----
  const token = D(await call('adminLogin', 'admin123')).token;
  let r = D(await call('getAdminRefs', token));
  ok(r.mapel.length === 1 && r.kelas.length === 2 && r.ujian.length === 1, 'getAdminRefs: mapel/kelas/ujian');
  r = D(await call('getQuestionBank', token, { mapelId: 'MPL-001' }));
  ok(r.total === 6 && r.items[0].typeLabel === 'Pilihan Ganda', 'getQuestionBank: 6 soal');
  ok(D(await call('getBankCount', token, 'MPL-001', ['KLS-001'], '')) === 6, 'getBankCount KLS-001 = 6');
  r = D(await call('getExams', token));
  ok(r[0].bank === 6 && r[0].open === true, 'getExams: bank 6 & terbuka');
  ok(D(await call('getDashboard', token)).totalSoal === 6, 'getDashboard: totalSoal 6');

  // tambah soal
  r = D(await call('saveQuestion', token, { Mapel_ID: 'MPL-001', Kelas_ID: 'KLS-001', Tipe_Soal: 'Pilihan Ganda', Pertanyaan: 'Soal baru tambahan?', Pilihan_A: 'A', Pilihan_B: 'B', Jawaban_Benar: 'A', Bobot: 1 }));
  ok(/^SOAL-\d{5}$/.test(r.id), 'saveQuestion: id baru ' + r.id);
  ok(D(await call('getQuestionBank', token, { mapelId: 'MPL-001' })).total === 7, 'bank jadi 7 soal');

  // ubah kelas massal: semua soal MPL-001 → tambah KLS-002
  const allIds = D(await call('getQuestionBank', token, { mapelId: 'MPL-001', pageSize: 100 })).items.map(x => x.id);
  r = D(await call('setQuestionsKelas', token, { ids: allIds }, 'ADD', ['KLS-002']));
  ok(r.updated >= 1 && r.kelas === 'XI TJKT 2', 'setQuestionsKelas ADD KLS-002: ' + r.updated + ' soal');
  ok(D(await call('getBankCount', token, 'MPL-001', ['KLS-002'], '')) === 7, 'KLS-002 sekarang punya 7 soal');

  // hapus massal 2 soal
  r = D(await call('deleteQuestions', token, { ids: allIds.slice(0, 2) }));
  ok(r.deleted === 2 && r.skipped === 0, 'deleteQuestions: 2 soal dihapus');
  ok(D(await call('getQuestionBank', token, { mapelId: 'MPL-001' })).total === 5, 'bank jadi 5 soal');

  // ---- alur ujian siswa ----
  r = D(await call('getStudentBootstrap'));
  ok(r.exams.length === 1 && r.subjects.length === 1, 'getStudentBootstrap: 1 ujian, 1 mapel');
  const st = D(await call('startExam', { mapelId: 'MPL-001', kelasId: 'KLS-001', nama: 'Budi Santoso' }));
  ok(/^EXAM-\d{8}-[A-Z0-9]{6}$/.test(st.sessionId) && !st.resumed, 'startExam: sesi baru ' + st.sessionId);
  const sid = st.sessionId;
  const sess = D(await call('getExamSession', sid));
  ok(!sess.final && sess.questions.length === 5 && !sess.questions[0].opts.some(o => 'ans' in o), 'getExamSession: 5 soal, tanpa kunci jawaban');

  // jawab 4 benar (A), 1 salah (B); semua kunci = A
  const answers = {}; sess.questions.forEach((q, i) => { answers[q.id] = i < 4 ? 'A' : 'B'; });
  r = D(await call('saveAnswersBatch', sid, answers, Date.now()));
  ok(!r.ended && r.saved === 5 && r.status === 'IN_PROGRESS', 'saveAnswersBatch: 5 jawaban tersimpan');

  // lanjut (resume) — tidak ada jeda nyata
  r = D(await call('getExamSession', sid));
  ok(Object.keys(r.answers).length === 5, 'jawaban tersimpan lintas-permintaan (cache app_kv)');

  // submit
  r = D(await call('submitExam', sid, {}, 'manual'));
  ok(r.final && r.status === 'SUBMITTED' && r.score === 80 && r.correct === 4 && r.wrong === 1, 'submitExam: nilai 80 (4 benar 1 salah)');

  // tidak boleh mengulang
  r = await call('startExam', { mapelId: 'MPL-001', kelasId: 'KLS-001', nama: 'Budi Santoso' });
  ok(!r.ok && r.code === 'ALREADY_DONE', 'startExam lagi → ALREADY_DONE (izinkanUlang off)');

  // ---- hasil admin ----
  r = D(await call('getResults', token, {}, 1, 50));
  ok(r.total === 1 && r.items[0].nilai === 80 && r.summary.rataRata === 80, 'getResults: 1 peserta nilai 80');
  r = D(await call('getParticipants', token, {}, 1));
  ok(r.total === 1 && r.running === 0, 'getParticipants: 1 selesai');
  r = D(await call('getSessionDetail', token, sid));
  ok(r.total === 5 && r.correct === 4 && r.answers.length === 5, 'getSessionDetail: detail 5 jawaban');
  r = D(await call('getClassRecap', token, { kelasId: 'KLS-001' }));
  ok(r.rows.length === 1 && r.rows[0].nama === 'Budi Santoso', 'getClassRecap: 1 siswa');

  // ---- data siswa + import ----
  r = D(await call('importStudents', token, [{ Nama_Siswa: 'Ani', Kelas: 'XI TJKT 1', NISN: '0071234561' }, { Nama_Siswa: 'Doni', Kelas: 'XI TJKT 1' }]));
  ok(r.imported === 2, 'importStudents: 2 siswa');
  ok(D(await call('getStudents', token, {})).total === 2, 'getStudents: 2 siswa');
  // sekarang kelas KLS-001 punya roster → startExam wajib pilih dari daftar
  r = await call('startExam', { mapelId: 'MPL-001', kelasId: 'KLS-001', nama: 'Orang Asing' });
  ok(!r.ok && r.code === 'ROSTER', 'startExam kelas ber-roster tanpa siswaId → ROSTER');

  // ---- export ----
  r = D(await call('exportResults', token, 'nilai', {}, 'json'));
  ok(r.headers.length > 0 && r.rows.length === 1, 'exportResults json: 1 baris');
  r = D(await call('exportResults', token, 'nilai', {}, 'csv'));
  ok(r.base64 && r.filename.endsWith('.csv'), 'exportResults csv: base64');

  // ---- pengaturan ----
  r = D(await call('saveSettings', token, { KKM: '80', APP_NAME: 'UJIAN SMKN1' }));
  ok(r.appName === 'UJIAN SMKN1', 'saveSettings: nama app berubah');

  // ---- upload gambar → Supabase Storage (mock globalThis.fetch) ----
  const PNG1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const realFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (u, opt) => { captured = { u: String(u), opt }; return { status: 200, ok: true, text: async () => '' }; };
  try {
    r = D(await call('uploadImage', token, { name: 'Soal 1 (A).png', mimeType: 'image/png', base64: PNG1 }));
    ok(/\/storage\/v1\/object\/public\/bank-soal\/\d+-\w{6}-soal-1-a\.png$/.test(r.url), 'uploadImage: URL publik bucket benar');
    ok(captured && /\/storage\/v1\/object\/bank-soal\//.test(captured.u) && captured.opt.method === 'POST' && captured.opt.body instanceof Uint8Array, 'uploadImage: POST bytes ke Storage API');
    ok(captured.opt.headers['Content-Type'] === 'image/png' && /^Bearer /.test(captured.opt.headers.Authorization), 'uploadImage: header mime + service key');
    let bad = await call('uploadImage', token, { name: 'x.txt', mimeType: 'text/plain', base64: PNG1 });
    ok(!bad.ok && bad.code === 'VALIDATION', 'uploadImage: tipe non-gambar ditolak');
    let noauth = await call('uploadImage', 'token-palsu', { name: 'a.png', mimeType: 'image/png', base64: PNG1 });
    ok(!noauth.ok && noauth.code === 'AUTH', 'uploadImage: token palsu ditolak (AUTH)');
  } finally { globalThis.fetch = realFetch; }

  console.log('\nSEMUA ' + n + ' UJI FITUR LULUS');
})().catch(e => { console.error('GAGAL:', e && e.stack ? e.stack : e); process.exit(1); });
