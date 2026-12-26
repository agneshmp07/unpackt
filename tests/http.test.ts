import { describe, expect, it } from 'vitest';
import { hourlyLimiter } from '../src/http';
import { setDb } from '../src/productDb';

setDb(null); // fake Open Food Facts only

describe('hourlyLimiter', () => {
  it('allows up to the limit per visitor in an hour, then refuses until an hour has passed', () => {
    let t = 0;
    const allow = hourlyLimiter(2, () => t);
    expect([allow('a'), allow('a'), allow('a')]).toEqual([true, true, false]);
    expect(allow('b')).toBe(true); // other visitors are counted apart
    t = 3_600_001;
    expect(allow('a')).toBe(true);
  });
});

import { createSearchHandler } from '../src/http';
import { ExtractedPack } from '../src/schema';
import { findRead, submitRead, validBarcode } from '../src/shopperReads';

const savedPack = { productName: 'Saved noodles', category: 'noodles', claims: [], ingredients: [{ name: 'wheat flour', declaredPercent: null, order: 0 }], nutrition: null, ocrConfidence: 0.9 };

function fakeRes() {
  const out = { status: 0, body: null as any };
  return { out, res: { writeHead: (s: number) => { out.status = s; }, end: (b: string) => { out.body = JSON.parse(b); } } as any };
}

describe('shopper reads', () => {
  it('accepts only barcodes with a correct check digit', () => {
    expect(['4006381333931', '036000291452', '96385074'].map(validBarcode)).toEqual([true, true, true]);
    expect(['4006381333932', '12345', '40063813339310', 'abcdefgh'].map(validBarcode)).toEqual([false, false, false, false]);
  });

  describe('filing a scan', () => {
    const code = '4006381333931';
    const none = { energyKcal: null, proteinG: null, carbsG: null, sugarsG: null, addedSugarsG: null, fatG: null, satFatG: null, fibreG: null, sodiumMg: null };
    const good = ExtractedPack.parse({ ...savedPack, productName: 'Zesty noodles', nutrition: { ...none, basis: 'per_100g', servingSizeG: null, energyKcal: 400, proteinG: 10, carbsG: 60, sugarsG: 5, fatG: 12, sodiumMg: 300 } });
    const flagged = ExtractedPack.parse({ ...good, claims: [{ text: 'No added sugar', location: 'front' }], ingredients: [{ name: 'Sugar', declaredPercent: null, order: 0 }] });
    /** Both tables in memory, behind the same REST calls the real ones get. */
    function memory() {
      const pub: any[] = [];
      let waiting: any[] = [];
      const keys: string[] = [];
      const fetcher = (async (url: string, init: any = {}) => {
        const u = new URL(url);
        keys.push(Object.keys(init.headers).join());
        const isPublic = u.pathname.endsWith('/shopper_reads');
        const row = init.body && JSON.parse(init.body);
        if (init.method === 'DELETE') waiting = [];
        else if (isPublic && row) pub.push(row);
        else if (row) waiting = [...waiting.filter((w) => w.shopper !== row.shopper), row];
        else return new Response(JSON.stringify(isPublic ? pub : waiting.filter((w) => `neq.${w.shopper}` !== u.searchParams.get('shopper') && w.flags === '')));
        return new Response(null, { status: 201 });
      }) as any;
      return { store: { url: 'https://x.supabase.co', key: 'sb_secret_test', fetcher }, pub, waiting: () => waiting, keys };
    }

    it('shows a scan to others only when a second shopper agrees', async () => {
      const m = memory();
      expect(await submitRead(m.store, code, good, '1.1.1.1')).toBe('waiting');
      expect(await submitRead(m.store, code, good, '1.1.1.1')).toBe('waiting'); // the same person twice is still one
      expect([m.pub.length, m.waiting().length]).toEqual([0, 1]);
      expect(JSON.stringify(m.waiting())).not.toContain('1.1.1.1');
      expect(await submitRead(m.store, code, good, '2.2.2.2')).toBe('public');
      expect([m.pub.length, m.waiting().length, m.pub[0].source]).toEqual([1, 0, 'agreed']);
      expect((await findRead(m.store, code))?.pack.productName).toBe('Zesty noodles');
      expect(m.keys.join()).not.toContain('authorization'); // new-style keys go in apikey only
    });
    it('keeps a scan with a flag waiting for a person, however many agree', async () => {
      const m = memory();
      for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) expect(await submitRead(m.store, code, flagged, ip)).toBe('waiting');
      expect(m.pub).toEqual([]);
      expect(m.waiting()[0].flags).not.toBe('');
    });
    it('does not match a different figure or product, and never replaces a public read', async () => {
      const m = memory();
      await submitRead(m.store, code, good, '1.1.1.1');
      expect(await submitRead(m.store, code, { ...good, nutrition: { ...good.nutrition!, sugarsG: 25 } }, '2.2.2.2')).toBe('waiting');
      expect(await submitRead(m.store, code, { ...good, productName: 'Other brand' }, '3.3.3.3')).toBe('waiting');
      expect(m.pub).toEqual([]);
      m.pub.push({ pack: good });
      expect(await submitRead(m.store, code, { ...good, nutrition: { ...good.nutrition!, sugarsG: 25 } }, '4.4.4.4')).toBe('waiting');
      expect([m.pub.length, m.pub[0].pack.nutrition.sugarsG]).toEqual([1, 5]);
    });
    it('does not keep a scan with no name, list or proper table', async () => {
      const m = memory();
      for (const part of [{ productName: null }, { ingredients: [] }, { nutrition: null }, { nutrition: { ...good.nutrition!, ...none, energyKcal: 400 } }]) {
        expect(await submitRead(m.store, code, ExtractedPack.parse({ ...good, ...part }), '1.1.1.1')).toBeNull();
      }
      expect(m.waiting()).toEqual([]);
    });
    it('hides a read no person approved if a later rule change flags it', async () => {
      const m = memory();
      m.pub.push({ pack: flagged, source: 'agreed' });
      expect(await findRead(m.store, code)).toBeNull();
      m.pub[0].source = 'approved';
      expect((await findRead(m.store, code))?.pack.productName).toBe('Zesty noodles');
    });
  });

  it('search falls back to a saved read when Open Food Facts has no record, and labels its source', async () => {
    const fetcher = (async (url: string) =>
      url.includes('openfoodfacts')
        ? new Response(JSON.stringify({ status: 0 }), { status: 200 })
        : new Response(JSON.stringify([{ pack: savedPack }]), { status: 200 })) as any;
    const handler = createSearchHandler({ fetcher, store: { url: 'https://x.supabase.co', key: 'k', fetcher } });
    const { out, res } = fakeRes();
    await handler({ method: 'GET', url: '/api/search?code=4006381333931', headers: {}, socket: {} } as any, res);
    expect(out.status).toBe(200);
    expect(out.body.source).toBe('shopper');
    expect(out.body.pack.productName).toBe('Saved noodles');

    const none = fakeRes();
    await createSearchHandler({ fetcher })({ method: 'GET', url: '/api/search?code=4006381333931', headers: {}, socket: {} } as any, none.res);
    expect(none.out.status).toBe(404); // no store configured: nothing to fall back to
  });

  const table = { basis: 'per_100g', servingSizeG: null, energyKcal: 400, proteinG: 9, carbsG: 60, sugarsG: 2, addedSugarsG: null, fatG: 14, satFatG: 6, fibreG: 3, sodiumMg: 900 };
  /** Search for one barcode with a saved read and an Open Food Facts answer. */
  const lookup = async (pack: unknown, off: () => Response) => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => { urls.push(url); return url.includes('supabase') ? new Response(JSON.stringify([{ pack, updated_at: '2025-07-26T00:00:00Z' }]), { status: 200 }) : off(); }) as any;
    const { out, res } = fakeRes();
    await createSearchHandler({ fetcher, store: { url: 'https://x.supabase.co', key: 'k', fetcher } })({ method: 'GET', url: '/api/search?code=4006381333931', headers: {}, socket: {} } as any, res);
    return { out, urls };
  };
  const offRecord = () => new Response(JSON.stringify({ status: 1, product: { code: '4006381333931', product_name: 'Typed record', ingredients: [{ text: 'Sugar' }], nutriments: { 'energy-kcal_100g': 380 } } }), { status: 200 });

  it('serves a complete saved read, with its photo date, without asking Open Food Facts', async () => {
    const { out, urls } = await lookup({ ...savedPack, nutrition: table }, offRecord);
    expect([out.body.source, out.body.readOn]).toEqual(['shopper', '2025-07-26']);
    expect(urls.every((u) => u.includes('supabase'))).toBe(true);
  });
  it('never lets a blank or partial saved read hide a usable Open Food Facts record', async () => {
    expect((await lookup({ ...savedPack, ingredients: [] }, offRecord)).out.body.source).toBe('off');
    expect((await lookup(savedPack, offRecord)).out.body.source).toBe('off');
    expect((await lookup(savedPack, () => new Response('', { status: 500 }))).out.body.source).toBe('shopper');
  });
  it('says "not found", not "could not be reached", for a barcode Open Food Facts does not have (HTTP 404)', async () => {
    const { out, res } = fakeRes();
    await createSearchHandler({ fetcher: (async () => new Response('{}', { status: 404 })) as any })({ method: 'GET', url: '/api/search?code=8901063999992', headers: {}, socket: {} } as any, res);
    expect([out.status, out.body.status]).toEqual([404, 'not_found']);
  });
});

import { Readable } from 'node:stream';
import { createAuditHandler, hourlyLimit } from '../src/http';

describe('POST /api/audit refuses costly or malformed requests', () => {
  const post = async (body: unknown, type = 'application/json', opts = {}) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers: { 'content-type': type }, socket: {} });
    const { out, res } = fakeRes();
    await createAuditHandler({ logFlags: false, ...opts })(req as any, res);
    return out.status;
  };
  it('refuses a photo that is not text, quickly, and malformed shapes', async () => {
    const t = Date.now();
    expect(await post({ images: [{ imageBase64: { length: 300_000_000 }, mediaType: 'image/jpeg' }] })).toBe(400);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(await post(null)).toBe(400);
    expect(await post({ images: [null] })).toBe(400);
    expect(await post({ images: Array(5).fill({ imageBase64: 'aa', mediaType: 'image/jpeg' }) })).toBe(400);
  });
  it('refuses an oversized pack and a request from another site\'s form', async () => {
    expect(await post({ pack: { ...savedPack, claims: Array(1000).fill({ text: 'x' }) } })).toBe(400);
    expect(await post({ pack: savedPack }, 'text/plain')).toBe(415);
    expect(await post({ pack: savedPack })).toBe(200);
  });
  it('a limit of 0 allows no photo checks, and a blank or bad setting uses the default', async () => {
    expect(['0', '', ' ', 'ten', undefined, '5'].map((v) => hourlyLimit(v, 10))).toEqual([0, 10, 10, 10, 10, 5]);
    expect(await post({ images: [{ imageBase64: 'aa', mediaType: 'image/jpeg' }] }, 'application/json', { photoChecksPerHour: 0 })).toBe(429);
  });
});

import { runPipeline } from '../src/pipeline';

describe('flags from photos', () => {
  const photo = { data: Buffer.from('x'), mediaType: 'image/jpeg' };
  const reply = (over: object) => JSON.stringify({ ...savedPack, ...over });
  it('keeps the result, with the flag held, when the second read fails', async () => {
    let n = 0;
    const send = async () => { if (n++ > 0) throw new Error('HTTP 429'); return reply({ category: 'biscuits', claims: [{ text: 'No added sugar', location: 'front' }], ingredients: [{ name: 'Sugar', declaredPercent: null, order: 0 }] }); };
    const r = await runPipeline({ images: [photo] }, { send });
    expect(r.status === 'done' && [r.report.flags.length, r.report.notSettled.length]).toEqual([0, 1]);
  });
  it('holds a flag that joins the front of one product to the back of another', async () => {
    const run = (backName: string) => runPipeline({ images: [{ ...photo, data: Buffer.from('front') }, { ...photo, data: Buffer.from('back') }] }, {
      send: async (i: any) => (Buffer.from(i.data, 'base64').toString() === 'front'
        ? reply({ category: 'biscuits', productName: 'Alpha Oats', claims: [{ text: 'No added sugar', location: 'front' }], ingredients: [] })
        : reply({ category: 'biscuits', productName: backName, ingredients: [{ name: 'Sugar', declaredPercent: null, order: 0 }] })),
    });
    const flags = async (name: string) => { const r = await run(name); return r.status === 'done' ? r.report.flags.length : -1; };
    expect([await flags('Beta Choco'), await flags('Alpha Oats Cookies')]).toEqual([0, 1]);
  });
});
