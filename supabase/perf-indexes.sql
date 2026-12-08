-- Indeks performa untuk Sistem Ujian Online (Supabase/PostgreSQL).
-- Mempercepat query terfilter pada jalur panas: sesi ujian, peserta, bank soal, siswa.
-- Aman dijalankan berulang (IF NOT EXISTS).

create index if not exists idx_peserta_session    on peserta_ujian (session_id);
create index if not exists idx_peserta_ujian      on peserta_ujian (ujian_id);
create index if not exists idx_peserta_siswa       on peserta_ujian (siswa_id);
create index if not exists idx_peserta_namekey     on peserta_ujian (name_key);
create index if not exists idx_peserta_status      on peserta_ujian (status);

create index if not exists idx_jawaban_session     on jawaban (session_id);
create index if not exists idx_pelanggaran_session on pelanggaran (session_id);

create index if not exists idx_bank_mapel          on bank_soal (mapel_id);
create index if not exists idx_siswa_kelas         on siswa (kelas_id);
create index if not exists idx_ujian_mapel         on ujian (mapel_id);

analyze peserta_ujian;
analyze jawaban;
analyze pelanggaran;
analyze bank_soal;
analyze siswa;
analyze ujian;
