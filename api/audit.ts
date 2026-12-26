// Vercel function for POST /api/audit. The page itself is served from public/ as a static file.
import { createAuditHandler, hourlyLimit } from '../src/http.js';

// No store: saved reads are read-only on the site. Saving would let anyone replace what everyone sees for a barcode.
export default createAuditHandler({ logFlags: false, photoChecksPerHour: hourlyLimit(process.env.PHOTO_CHECKS_PER_HOUR, 10) });
