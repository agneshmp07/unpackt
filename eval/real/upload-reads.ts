// Loads the packs read in the overnight photo run into the Supabase table shopper_reads (one row per barcode), so
// a later check of the same barcode is served from the database with no photo read. Dry run unless --go. Keys come from .env.
//   npx tsx eval/real/upload-reads.ts --go
// Run it again after any rule change: rows that no longer qualify are taken out of the table.
import fs from 'node:fs';
import { auditPack } from '../../src/audit';
import { categoryStatus } from '../../src/config';
import { ExtractedPack } from '../../src/schema';
import { storeFromEnv, storeKey, validBarcode } from '../../src/shopperReads';
import { redact } from './redact';

try { process.loadEnvFile(); } catch { /* keys from the shell */ }
const read = (f: string) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});
const all: Record<string, any> = { ...read('eval/real/photo-results.json'), ...read('eval/real/photo-results.only.json') };
const review: Record<string, string> = read('eval/real/photo-review.json');
const DAY = 86_400_000;

/** Why this read must not be served from the database, or null when it may be. */
function reject(code: string, r: any): string | null {
  if (r.status !== 'done') return 'not read';
  if (!validBarcode(code) || /^0+$/.test(code)) return 'not a valid barcode';
  // Shops print their own codes in these ranges, so one code can be different products.
  if (/^(02|04|2)/.test(storeKey(code)) || (code.length === 8 && /^[02]/.test(code))) return 'shop-internal barcode';
  const parsed = ExtractedPack.safeParse(r.pack);
  if (!parsed.success) return 'does not fit the pack shape';
  const pack = parsed.data;
  if (!pack.nutrition && pack.ingredients.length === 0) return 'no table and no ingredients';
  if (categoryStatus(pack.category) !== 'demo') return 'category not checked';
  if (Object.values(r.photoDates ?? {}).length === 0) return 'no photo date';
  const flags = auditPack(pack).flags;
  if (flags.length === 0) return null;
  // A stored read skips the live small-photo and second-read checks, so a flag must have passed them, and a photo review.
  const held = new Set((r.report?.notSettled ?? []).filter((n: any) => / But (a second read|the (nutrition table|ingredient list) was read from)/.test(n.evidence)).map((n: any) => `${n.ruleId}|${n.claimText}`));
  if (flags.some((f) => held.has(`${f.ruleId}|${f.claimText}`))) return 'flag held back when read';
  if (flags.some((f) => !/^Correct\b/.test(review[`${code}|${redact(f.claimText, r.off, pack.productName)}`] ?? ''))) return 'flag not confirmed on the photo';
  const dates = Object.values<string>(r.photoDates ?? {}).map((d) => Date.parse(d));
  return Math.max(...dates) - Math.min(...dates) > 180 * DAY ? 'flag from photos over 180 days apart' : null;
}

const rows: Array<{ code: string; pack: unknown; updated_at: string }> = [];
const dropped: string[] = [];
const why: Record<string, number> = {};
let flagged = 0;
for (const [code, r] of Object.entries(all)) {
  const reason = reject(code, r);
  if (reason) {
    why[reason] = (why[reason] ?? 0) + 1;
    if (validBarcode(code)) dropped.push(storeKey(code));
    continue;
  }
  if (auditPack(r.pack).flags.length) flagged++;
  // The date shown to shoppers is the oldest photo's: the pack may have changed since.
  rows.push({ code: storeKey(code), pack: r.pack, updated_at: new Date(Object.values<string>(r.photoDates).sort()[0]!).toISOString() });
}
const kept = new Set(rows.map((r) => r.code));
const remove = dropped.filter((c) => !kept.has(c));
const mb = (Buffer.byteLength(JSON.stringify(rows)) / 1e6).toFixed(1);
console.log(`${rows.length} packs to upload (${mb} MB), ${flagged} of them with a flag. Left out:`, why);

if (process.argv.includes('--go')) {
  const store = storeFromEnv();
  if (!store) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first.');
  const h: Record<string, string> = { apikey: store.key, 'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal' };
  if (store.key.startsWith('eyJ')) h.authorization = `Bearer ${store.key}`;
  const call = async (query: string, init: RequestInit) => {
    const res = await fetch(`${store.url}/rest/v1/shopper_reads?${query}`, { ...init, headers: h });
    if (!res.ok) throw new Error(`${init.method} failed: ${res.status} ${await res.text()}`);
  };
  // Reads that came from shoppers are newer than the photo run's: never replaced or removed here.
  const theirs = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${store.url}/rest/v1/shopper_reads?source=neq.run&select=code&order=code&limit=1000&offset=${from}`, { headers: h });
    if (!res.ok) throw new Error(`Reading shoppers' codes failed: ${res.status} ${await res.text()}`);
    const page = (await res.json()) as Array<{ code: string }>;
    page.forEach((r) => theirs.add(r.code));
    if (page.length < 1000) break;
  }
  const mine = rows.filter((r) => !theirs.has(r.code));
  for (let i = 0; i < mine.length; i += 200) {
    await call('on_conflict=code', { method: 'POST', body: JSON.stringify(mine.slice(i, i + 200)) });
    console.log(`${Math.min(i + 200, mine.length)}/${mine.length}`);
  }
  for (let i = 0; i < remove.length; i += 200) await call(`source=eq.run&code=in.(${remove.slice(i, i + 200).join(',')})`, { method: 'DELETE' });
}
