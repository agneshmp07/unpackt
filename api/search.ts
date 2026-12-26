// Vercel function for GET /api/search (product search and lookup on Open Food Facts).
import { createSearchHandler, hourlyLimit } from '../src/http.js';
import { storeFromEnv } from '../src/shopperReads.js';

export default createSearchHandler({ perHour: hourlyLimit(process.env.SEARCHES_PER_HOUR, 120), store: storeFromEnv() });
