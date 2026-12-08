#!/usr/bin/env bash
# Regenerasi bundle.index.ts (file tunggal untuk di-deploy ke Supabase Edge Function)
# dari app.mjs + features.mjs + handler Deno. Jalankan dari folder ini.
set -euo pipefail
cd "$(dirname "$0")"

HANDLER_START=$(grep -n "Titik masuk Deno" bundle.index.ts | head -1 | cut -d: -f1)
sed -n "${HANDLER_START},\$p" bundle.index.ts > /tmp/_handler.part
grep -v "^import { createHash, randomUUID } from 'node:crypto';" app.mjs > /tmp/_app.part

{
  echo "import { createHash, randomUUID } from 'node:crypto';"
  cat /tmp/_app.part
  echo ""
  cat features.mjs
  echo ""
  cat /tmp/_handler.part
} > /tmp/_bundle.new.ts

cp /tmp/_bundle.new.ts bundle.index.ts
cp bundle.index.ts /tmp/_bundle.check.mjs
node --check /tmp/_bundle.check.mjs
echo "bundle.index.ts: $(wc -l < bundle.index.ts) baris — sintaks OK"
