-- ============================================================
-- migrate-v3.sql — Migrasi Sistem Ujian Online ke arsitektur:
--   Frontend (GitHub Pages)  →  Edge Function (service_role)  →  Postgres
--   Upload gambar soal tetap lewat Apps Script → Google Drive.
--
-- Jalankan SEKALI di Supabase → SQL Editor, SETELAH Supabase.sql.
-- Aman dijalankan ulang (idempoten).
-- ============================================================

-- 1) Tabel serba-guna pengganti Script Properties + CacheService + LockService.
--    k   = kunci
--    v   = nilai (teks / JSON)
--    exp = kedaluwarsa; NULL = permanen (seperti Script Properties)
create table if not exists app_kv (
  k   text primary key,
  v   text,
  exp timestamptz
);
create index if not exists app_kv_exp_idx on app_kv (exp);

-- 2) Kunci keamanan: SEMUA tabel hanya boleh diakses lewat service_role
--    (dipakai Edge Function). anon & authenticated TIDAK pernah menyentuh data.
--    service_role otomatis mem-bypass RLS, jadi cukup: aktifkan RLS + cabut hak anon,
--    dan jangan buat policy permissive apa pun.
do $$
declare t text;
begin
  foreach t in array array[
    'config','mapel','kelas','siswa','bank_soal','ujian',
    'peserta_ujian','jawaban','pelanggaran','log_aktivitas','app_kv'
  ] loop
    execute format('alter table if exists %I enable row level security;', t);
    execute format('revoke all on table %I from anon, authenticated;', t);
  end loop;
end $$;

-- Jika versi lama sempat membuat policy permissive untuk anon, buang.
do $$
declare r record;
begin
  for r in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in ('config','mapel','kelas','siswa','bank_soal','ujian',
                        'peserta_ujian','jawaban','pelanggaran','log_aktivitas','app_kv')
  loop
    execute format('drop policy if exists %I on %I.%I;', r.policyname, r.schemaname, r.tablename);
  end loop;
end $$;

-- 3) Pembersih baris kedaluwarsa di app_kv (dipanggil sesekali oleh Edge Function).
create or replace function app_kv_gc() returns void
language sql as $$
  delete from app_kv where exp is not null and exp < now();
$$;

-- Selesai. Secret key (service_role) tidak disimpan di sini — Supabase menyuntikkannya
-- otomatis ke Edge Function sebagai SUPABASE_SERVICE_ROLE_KEY.
