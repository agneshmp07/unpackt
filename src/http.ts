import type { IncomingMessage, ServerResponse } from 'node:http';
import { runPipeline, MAX_PHOTOS } from './pipeline.js';
import { MAX_IMAGE_BYTES } from './extract/extractPack.js';
import { productPack, searchProducts } from './off.js';
import { findRead, submitRead, validBarcode, type Store } from './shopperReads.js';

/** Limits on a pack sent as JSON. The largest of 14,048 real reads is under 10 KB. */
const MAX_PACK_BYTES = 64 * 1024;
const MAX_PACK_ITEMS = 200;

/** An hourly limit from an environment variable. 0 allows none; a blank or unreadable value uses the default, never "no limit". */
export function hourlyLimit(value: string | undefined, fallback: number): number {
  const n = Number(value?.trim() || NaN);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const MAX_BODY_BYTES = MAX_PHOTOS * (Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 1024) + 64 * 1024;

interface AuditBody {
  images?: Array<{ imageBase64?: string; mediaType?: string }>;
  pack?: unknown;
  /** Barcode to save this photo read under, sent only when the shopper ticks the consent box. */
  share?: string;
}

export interface HandlerOptions {
  /** Write flags to the internal log. Off for the public deployment: it has no writable disk and keeps no records. */
  logFlags: boolean;
  /** Photo checks allowed per visitor per hour, so a public copy can't run through the API key. Unset: no limit. */
  photoChecksPerHour?: number;
  /** Where consented photo reads are saved. Unset: nothing is saved. */
  store?: Store | null;
}

export function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  const payload = type === 'application/json' ? JSON.stringify(body) : (body as Buffer);
  res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Counts requests per key in a sliding one-hour window.
 * shortcut: memory only, so each server instance counts on its own and a cold start resets it; use a shared store (e.g. Redis) if abuse appears.
 */
export function hourlyLimiter(max: number, now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const t = now();
    const recent = (hits.get(key) ?? []).filter((at) => t - at < 3_600_000);
    if (recent.length >= max) {
      hits.set(key, recent);
      return false;
    }
    recent.push(t);
    hits.set(key, recent);
    if (hits.size > 10_000) hits.clear(); // keeps memory bounded under a flood of addresses
    return true;
  };
}

function clientKey(req: IncomingMessage): string {
  const header = req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'];
  const first = (Array.isArray(header) ? header[0] : header)?.split(',')[0]?.trim();
  return first || req.socket.remoteAddress || 'unknown';
}

/** Handles POST /api/audit. Shared by the local server and the Vercel function. */
export function createAuditHandler(opts: HandlerOptions) {
  const allow = opts.photoChecksPerHour === undefined ? null : hourlyLimiter(opts.photoChecksPerHour);
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // GET tells the page whether shared reads are switched on, so it shows the consent box only then.
      if (req.method === 'GET') return send(res, 200, { status: 'ok', sharing: Boolean(opts.store) });
      if (req.method !== 'POST') return send(res, 405, { status: 'invalid', reason: 'Use POST.' });
      // A JSON content type makes browsers block other sites from spending a visitor's photo checks.
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { status: 'invalid', reason: 'Send the request as application/json.' });
      const text = await readBody(req);
      const body = JSON.parse(text) as AuditBody | null;
      if (body === null || typeof body !== 'object') throw new SyntaxError('Send one or more photos, or a pack JSON.');
      const photos = body.images ?? [];
      if (!Array.isArray(photos) || photos.some((p) => typeof p?.imageBase64 !== 'string' || typeof p.mediaType !== 'string')) {
        throw new SyntaxError('images must be a list of photos.');
      }
      if (photos.length > MAX_PHOTOS) throw new SyntaxError(`Send up to ${MAX_PHOTOS} photos of one pack.`);
      if (photos.length === 0) {
        const pack = body.pack as { claims?: unknown[]; ingredients?: unknown[] } | null | undefined;
        if (text.length > MAX_PACK_BYTES || (pack?.claims?.length ?? 0) > MAX_PACK_ITEMS || (pack?.ingredients?.length ?? 0) > MAX_PACK_ITEMS) throw new SyntaxError('The pack is too large.');
      }
      // Only photo checks call the paid photo reader; re-checks of an already read pack are free.
      if (photos.length > 0 && allow && !allow(clientKey(req))) {
        return send(res, 429, { status: 'limited', reason: `This demo allows ${opts.photoChecksPerHour} photo checks an hour per visitor. Please try again later, or try the example pack.` });
      }
      const images = photos.map((p) => ({ data: Buffer.from(p.imageBase64!, 'base64'), mediaType: p.mediaType! }));
      const input = images.length > 0 ? { images } : { pack: body.pack };
      const result = await runPipeline(input, opts.logFlags ? {} : { log: () => {} });
      if (result.status !== 'done') return send(res, 422, result);
      // Only fresh photo reads are saved: a pack sent as JSON never went through the photo reader.
      const code = typeof body.share === 'string' ? body.share.trim() : '';
      let saved: 'public' | 'waiting' | null = null;
      if (opts.store && images.length > 0 && validBarcode(code)) {
        try {
          saved = await submitRead(opts.store, code, result.pack, clientKey(req));
        } catch (err) {
          console.error('Saving the read failed:', err); // the shopper still gets their result
        }
      }
      return send(res, 200, { ...result, saved });
    } catch (err) {
      // Bad JSON or a bad image is the caller's fault (400). Anything else is ours (500).
      const badInput = err instanceof SyntaxError || (err instanceof Error && /Unsupported image|Image must|too large/.test(err.message));
      const message = err instanceof Error ? err.message : 'Unexpected error.';
      if (!badInput) console.error('Audit failed:', err);
      send(res, badInput ? 400 : 500, { status: badInput ? 'invalid' : 'error', reason: message });
    }
  };
}

/**
 * Handles GET /api/search: ?q= lists matching Open Food Facts products, ?code= returns one product as a pack,
 * which the page then sends to /api/audit like any other pack.
 */
export function createSearchHandler(opts: { perHour?: number; fetcher?: typeof fetch; store?: Store | null } = {}) {
  const allow = opts.perHour === undefined ? null : hourlyLimiter(opts.perHour);
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method !== 'GET') return send(res, 405, { status: 'invalid', reason: 'Use GET.' });
      const url = new URL(req.url ?? '', 'http://localhost');
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 80);
      const code = (url.searchParams.get('code') ?? '').trim();
      if (!q && !/^\d{6,14}$/.test(code)) return send(res, 400, { status: 'invalid', reason: 'Type a product name, or give a barcode of 6 to 14 digits.' });
      if (allow && !allow(clientKey(req))) return send(res, 429, { status: 'limited', reason: 'Too many searches this hour. Please try again later.' });
      if (code) {
        const saved = opts.store ? await findRead(opts.store, code).catch((err) => (console.error('Lookup of saved reads failed:', err), null)) : null;
        const sendSaved = () => send(res, 200, { status: 'done', ...saved, image: null, source: 'shopper' });
        // A complete saved read comes first: it is more exact than a volunteer's typed record and costs no photo read.
        if (saved?.pack.nutrition && saved.pack.ingredients.length > 0) return sendSaved();
        const found = await productPack(code, opts.fetcher).catch((err) => { if (saved) return null; throw err; });
        // A partial one only fills in where Open Food Facts has nothing to check.
        if (saved && !(found && (found.pack.nutrition || found.pack.ingredients.length > 0))) return sendSaved();
        return found ? send(res, 200, { status: 'done', ...found, source: 'off' }) : send(res, 404, { status: 'not_found', reason: 'Open Food Facts has no product with that barcode.' });
      }
      return send(res, 200, { status: 'done', hits: await searchProducts(q, opts.fetcher) });
    } catch (err) {
      console.error('Search failed:', err);
      send(res, 502, { status: 'error', reason: 'Open Food Facts could not be reached. Please try again.' });
    }
  };
}
