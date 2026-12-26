// Loads the packs read in the overnight photo run into the Supabase table shopper_reads (one row per barcode), so
// a later check of the same barcode is served from the database with no photo read. Dry run unless --go.
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npx tsx eval/real/upload-reads.ts --go
import fs from 'node:fs';
import { ExtractedPack } from '../../src/schema';
import { storeFromEnv, validBarcode } from '../../src/shopperReads';

const read = (f: string) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});
const all: Record<string, { status?: string; pack?: unknown }> = { ...read('eval/real/photo-results.json'), ...read('eval/real/photo-results.only.json') };

const rows: Array<{ code: string; pack: unknown }> = [];
let skipped = 0;
for (const [code, r] of Object.entries(all)) {
  const ok = r.status === 'done' && validBarcode(code) && ExtractedPack.safeParse(r.pack).success;
  if (ok) rows.push({ code, pack: r.pack }); else skipped++;
}
const mb = (Buffer.byteLength(JSON.stringify(rows)) / 1e6).toFixed(1);
console.log(`${rows.length} packs to upload (${mb} MB), ${skipped} skipped (not read, or not a valid barcode)`);

if (process.argv.includes('--go')) {
  const store = storeFromEnv();
  if (!store) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first.');
  const h: Record<string, string> = { apikey: store.key, 'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal' };
  if (store.key.startsWith('eyJ')) h.authorization = `Bearer ${store.key}`;
  for (let i = 0; i < rows.length; i += 200) {
    const res = await fetch(`${store.url}/rest/v1/shopper_reads?on_conflict=code`, { method: 'POST', headers: h, body: JSON.stringify(rows.slice(i, i + 200)) });
    if (!res.ok) throw new Error(`Batch at ${i} failed: ${res.status} ${await res.text()}`);
    console.log(`${Math.min(i + 200, rows.length)}/${rows.length}`);
  }
}
