/* ============================================================
   config.js — SATU-SATUNYA file yang perlu diubah setelah deploy.

   API_URL    = Edge Function Supabase (semua fitur).
                Bentuk: https://<ref-proyek>.supabase.co/functions/v1/api
                Dapatkan: Supabase → Edge Functions → api → URL.

   UPLOAD_URL = Web App Apps Script, KHUSUS upload gambar soal → Google Drive.
                Bentuk: https://script.google.com/macros/s/XXXX/exec
                (deployment Apps Script yang lama dibiarkan hidup hanya untuk ini).

   Kedua URL ini boleh publik. Kunci rahasia Supabase TIDAK PERNAH ditaruh di sini
   (disuntik otomatis ke Edge Function sebagai SUPABASE_SERVICE_ROLE_KEY).
   ============================================================ */
window.APP_CONFIG = {
  API_URL: 'https://xegefxtqxxnzkdpddlfi.supabase.co/functions/v1/api',
  UPLOAD_URL: 'https://script.google.com/macros/s/AKfycbyDKGYSIRxeSrpVetJXJ-d5Ms_RsKyWCXKzZnqoGLg-sBOhDP47fCUyPJrruZXe05M/exec'
};
