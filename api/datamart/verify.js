// api/datamart/verify.js
// Pre-check: can this MTN number receive data? Does NOT place an order or charge anything.
// Needs the environment variable DATAMART_API_KEY in Vercel (Project -> Settings -> Environment Variables).

const CACHE = new Map();   // phone -> { t, j }
const HITS = new Map();    // ip -> [timestamps]
const TTL = 10 * 60 * 1000;

function local(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.startsWith('00233')) d = d.slice(2);
  if (d.length === 12 && d.startsWith('233')) d = '0' + d.slice(3);
  else if (d.length === 9) d = '0' + d;
  return /^0\d{9}$/.test(d) ? d : '';
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Use POST' });

  const key = process.env.DATAMART_API_KEY || process.env.DATAMART_KEY || process.env.DATAMART_API_TOKEN;
  if (!key) return res.status(500).json({ status: 'error', code: 'NO_KEY', message: 'DATAMART_API_KEY is not set in Vercel' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const phone = local(body && (body.phoneNumber || body.phone));
  if (!phone) return res.status(400).json({ status: 'error', code: 'BAD_NUMBER', message: 'Invalid phone number' });

  const now = Date.now();
  const hit = CACHE.get(phone);
  if (hit && now - hit.t < TTL) return res.status(200).json(hit.j);

  // light per-visitor limit, so one person cannot use up the shared DataMart limit (2 checks per minute)
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  const arr = (HITS.get(ip) || []).filter(t => now - t < 60000);
  if (arr.length >= 6) return res.status(429).json({ status: 'error', code: 'TOO_MANY', retryAfter: 30 });
  arr.push(now); HITS.set(ip, arr);

  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch('https://api.datamartgh.shop/api/developer/verify-number', {
      method: 'POST',
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: phone }),
      signal: ctrl.signal
    });
    let j = {};
    try { j = await r.json(); } catch (e) {}
    if (r.ok && j && j.status === 'success' && j.data) {
      CACHE.set(phone, { t: Date.now(), j });
      if (CACHE.size > 500) CACHE.delete(CACHE.keys().next().value);
      return res.status(200).json(j);
    }
    return res.status(r.status >= 400 ? r.status : 502).json({
      status: 'error', code: (j && j.code) || 'UPSTREAM', retryAfter: j && j.retryAfter,
      message: (j && j.message) || 'DataMart check failed'
    });
  } catch (e) {
    return res.status(504).json({ status: 'error', code: 'TIMEOUT', message: 'DataMart did not answer in time' });
  } finally {
    clearTimeout(tm);
  }
};
