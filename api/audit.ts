// Vercel function for POST /api/audit. The page itself is served from public/ as a static file.
import { createAuditHandler, hourlyLimit } from '../src/http.js';
import { storeFromEnv } from '../src/shopperReads.js';

export default createAuditHandler({ logFlags: false, photoChecksPerHour: hourlyLimit(process.env.PHOTO_CHECKS_PER_HOUR, 10), store: storeFromEnv() });
