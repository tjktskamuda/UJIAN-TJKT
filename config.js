/* ============================================================
   config.js — SATU-SATUNYA file yang perlu diubah setelah deploy.

   API_URL = Edge Function Supabase (semua fitur, termasuk upload gambar soal).
             Bentuk: https://<ref-proyek>.supabase.co/functions/v1/api
             Dapatkan: Supabase → Edge Functions → api → URL.

   Gambar soal disimpan di Supabase Storage (bucket publik "bank-soal").
   URL ini boleh publik. Kunci rahasia Supabase TIDAK PERNAH ditaruh di sini
   (disuntik otomatis ke Edge Function sebagai SUPABASE_SERVICE_ROLE_KEY).
   ============================================================ */
window.APP_CONFIG = {
  API_URL: 'https://xegefxtqxxnzkdpddlfi.supabase.co/functions/v1/api'
};
