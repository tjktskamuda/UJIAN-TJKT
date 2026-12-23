/**
 * index.ts — Titik masuk Supabase Edge Function "api".
 * Menerima POST { fn, args } dari frontend (GitHub Pages) dan mengembalikan { ok, data } / { ok:false, code, msg }.
 *
 * PENTING saat deploy: matikan "Verify JWT" untuk function ini (verify_jwt = false),
 * karena siswa/guru mengakses tanpa login Supabase — keamanan ditangani token admin aplikasi sendiri.
 * SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY otomatis tersedia; set APP_PUBLIC_URL (URL GitHub Pages) opsional.
 */
import { makeApi } from './app.mjs';
import { registerAll } from './features.mjs';

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
  'Access-Control-Max-Age': '86400'
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'content-type': 'application/json;charset=utf-8' } });

// deno-lint-ignore no-explicit-any
(globalThis as any).Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ ok: false, code: 'METHOD', msg: 'Gunakan metode POST.' }, 405);

  let body: { fn?: string; args?: unknown[]; dk?: string } = {};
  try { body = await req.json(); } catch (_e) { body = {}; }

  // deno-lint-ignore no-explicit-any
  const D = (globalThis as any).Deno;
  const env = {
    SUPABASE_URL: D.env.get('SUPABASE_URL'),
    SUPABASE_SERVICE_ROLE_KEY: D.env.get('SUPABASE_SERVICE_ROLE_KEY'),
    APP_PUBLIC_URL: D.env.get('APP_PUBLIC_URL') || '',
    DEVICE_KEY: String((body && body.dk) || '') // kunci perangkat siswa (lihat checkDevice_ di features.mjs)
  };

  const api = makeApi({ env, fetch: globalThis.fetch });
  registerAll(api);

  try {
    const res = await api.dispatch(String(body.fn || ''), Array.isArray(body.args) ? body.args : []);
    return json(res);
  } catch (_e) {
    return json({ ok: false, code: 'SERVER', msg: 'Terjadi kesalahan pada server.' });
  }
});
