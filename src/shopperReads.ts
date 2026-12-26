// Packs read from shoppers' photos (with their consent), saved by barcode in Supabase so the next search finds them.
// Talks to Supabase's REST API with fetch; the table is set up by docs/supabase.sql.
import { createHmac } from 'node:crypto';
import { auditPack } from './audit.js';
import { categoryStatus } from './config.js';
import { countNutrients, FULL_TABLE_MIN_VALUES, mergePacks, MergeConflictError } from './extract/merge.js';
import { differentProducts } from './pipeline.js';
import { ExtractedPack } from './schema.js';

export interface Store {
  url: string;
  key: string;
  fetcher?: typeof fetch;
}

/** Null when Supabase isn't configured: saving and lookup are then simply off. */
export function storeFromEnv(env: NodeJS.ProcessEnv = process.env): Store | null {
  const url = env.SUPABASE_URL?.replace(/\/+$/, '');
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? { url, key } : null;
}

/** EAN-8, UPC-A or EAN-13 with a correct check digit, so a mistyped barcode never files a read under another product. */
export function validBarcode(code: string): boolean {
  if (!/^(\d{8}|\d{12}|\d{13})$/.test(code)) return false;
  const digits = [...code].map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((s, n, i) => s + n * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** A 12-digit UPC-A and its 13-digit form with a leading 0 are one barcode. */
export const storeKey = (code: string) => (code.length === 12 ? `0${code}` : code);

function headers(store: Store): Record<string, string> {
  // New "sb_secret_" keys go in apikey only; a legacy service_role JWT also goes in Authorization.
  const h: Record<string, string> = { apikey: store.key, 'content-type': 'application/json' };
  if (store.key.startsWith('eyJ')) h.authorization = `Bearer ${store.key}`;
  return h;
}

async function call(store: Store, path: string, init: RequestInit = {}, prefer = 'return=minimal'): Promise<Response> {
  const res = await (store.fetcher ?? fetch)(`${store.url}/rest/v1/${path}`, { ...init, headers: { ...headers(store), prefer }, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`Supabase ${init.method ?? 'GET'} failed: ${res.status} ${await res.text()}`);
  return res;
}

const complete = (p: ExtractedPack) => Boolean(p.productName && p.ingredients.length > 0 && p.nutrition && countNutrients(p.nutrition) >= FULL_TABLE_MIN_VALUES);

/** One pack from two scans that name the same product and agree on every figure and ingredient both show, or null. */
function agreed(a: ExtractedPack, b: ExtractedPack): ExtractedPack | null {
  if (!complete(a) || !complete(b) || differentProducts([a, b])) return null;
  try {
    return mergePacks([a, b]);
  } catch (err) {
    if (err instanceof MergeConflictError) return null;
    throw err;
  }
}

/**
 * Files a shopper's scan. It is shown to others ('public') only when a second shopper's scan agrees and no claim is
 * flagged. Anything else waits ('waiting') until a person ticks "approved" in pending_reads (docs/supabase.sql).
 * It never replaces a read that is already public. null: not enough was read to be worth keeping.
 * shortcut: two shoppers are told apart by network address, so one person on two networks counts as two; add sign-in if that is abused.
 */
export async function submitRead(store: Store, code: string, pack: ExtractedPack, address: string): Promise<'public' | 'waiting' | null> {
  if (!complete(pack) || categoryStatus(pack.category) !== 'demo') return null;
  const key = storeKey(code);
  const current = await findRead(store, key);
  if (current && agreed(current.pack, pack)) return 'public';

  // Scrambled per barcode, so scans of different products can't be linked to one person.
  const shopper = createHmac('sha256', store.key).update(`${key}|${address}`).digest('hex').slice(0, 16);
  const flags = auditPack(pack).flags;
  if (!current && flags.length === 0) {
    const others = (await (await call(store, `pending_reads?code=eq.${key}&shopper=neq.${shopper}&flags=eq.&select=pack&order=created_at.desc&limit=20`)).json()) as Array<{ pack: unknown }>;
    for (const row of others) {
      const other = ExtractedPack.safeParse(row.pack);
      const both = other.success ? agreed(other.data, pack) : null;
      if (!both || auditPack(both).flags.length > 0) continue;
      await call(store, 'shopper_reads?on_conflict=code', { method: 'POST', body: JSON.stringify({ code: key, pack: both, source: 'agreed' }) }, 'resolution=ignore-duplicates,return=minimal');
      await call(store, `pending_reads?code=eq.${key}`, { method: 'DELETE' });
      return 'public';
    }
  }
  const row = { code: key, shopper, product: pack.productName, flags: flags.map((f) => f.evidence).join('\n'), pack, created_at: new Date().toISOString() };
  await call(store, 'pending_reads?on_conflict=code,shopper', { method: 'POST', body: JSON.stringify(row) }, 'resolution=merge-duplicates,return=minimal');
  return 'waiting';
}

/** The saved read for this barcode, or null. A row that no longer fits the pack shape is ignored. */
export async function findRead(store: Store, code: string): Promise<{ pack: ExtractedPack; readOn: string | null } | null> {
  const res = await (store.fetcher ?? fetch)(`${store.url}/rest/v1/shopper_reads?code=eq.${encodeURIComponent(storeKey(code))}&select=pack,updated_at,source`, {
    headers: headers(store),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Supabase lookup failed: ${res.status}`);
  // A read with neither table nor ingredients shows nothing, so it never stands in for another record.
  const rows = (await res.json()) as Array<{ pack: unknown; updated_at?: string; source?: string }>;
  const parsed = rows[0] ? ExtractedPack.safeParse(rows[0].pack) : null;
  // Published with no flag and seen by no person: if a later rule change flags it, it needs a person first.
  if (parsed?.success && rows[0]?.source === 'agreed' && auditPack(parsed.data).flags.length > 0) return null;
  return parsed?.success && (parsed.data.nutrition || parsed.data.ingredients.length > 0) ? { pack: parsed.data, readOn: rows[0]?.updated_at?.slice(0, 10) ?? null } : null;
}
