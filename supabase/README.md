# Backend — Supabase Edge Function `api`

Arsitektur: **GitHub Pages (frontend) → Edge Function `api` (service_role) → Postgres**.
Upload gambar soal tetap lewat Apps Script → Google Drive (UPLOAD_URL di frontend/config.js).

## Isi
- `migrate-v3.sql` — jalankan sekali di Supabase → SQL Editor (tabel app_kv + penguncian RLS).
- `functions/api/index.ts` — titik masuk Deno (modular: impor app.mjs + features.mjs).
- `functions/api/app.mjs` — fondasi (DB/PostgREST, util, config, auth, cache/lock via app_kv).
- `functions/api/features.mjs` — semua fungsi fitur (bank soal, ujian, hasil, dst).
- `functions/api/bundle.index.ts` — gabungan 1-file (yang di-deploy lewat dashboard editor).
- `functions/api/pgmock.mjs`, `test-foundation.mjs`, `test-features.mjs` — uji logika di Node (tanpa jaringan): `node test-foundation.mjs && node test-features.mjs`.

## Deploy ulang
Dashboard editor: tempel isi `bundle.index.ts` ke function `api`, Deploy, dan pastikan **Verify JWT = OFF**.
(Atau CLI: `supabase functions deploy api` dari folder `functions/` dengan `index.ts` modular.)
Set env opsional `APP_PUBLIC_URL` = URL GitHub Pages.
