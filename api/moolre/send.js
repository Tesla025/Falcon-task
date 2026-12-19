// api/datamart/send.js
// Sends ONE paid MTN order to DataMart. The browser only sends the order id;
// everything else (phone, size, price, payment) is read and checked here.
//
// Vercel environment variables:
//   DATAMART_API_KEY   (required)  your DataMart API key
//   DATAMART_BASE_URL  (optional)  default https://api.datamartgh.shop/api/developer
//   DATAMART_AUTO      (optional)  set to "off" to pause auto-sending instantly
//   MOOLRE_API_USER / MOOLRE_API_PUBKEY / MOOLRE_ACCOUNT  (already set for Moolre)
//   FIREBASE_DB_URL / FIREBASE_DB_PATH (optional, default to your site's values)

import crypto from 'crypto';

const FB =
  (process.env.FIREBASE_DB_URL || 'https://falcon-task-default-rtdb.firebaseio.com').replace(/\/$/, '') +
  (process.env.FIREBASE_DB_PATH || '/falconTaskDB');
const DM_BASE = (process.env.DATAMART_BASE_URL || 'https://api.datamartgh.shop/api/developer').replace(/\/$/, '');
const STALE_MS = 2 * 60 * 1000; // a "SENDING" claim older than this may be retried (safe: same idempotency key)
const MAX_GB = 50;

async function fbGet(path) {
  const r = await fetch(`${FB}${path}.json`, { cache: 'no-store' });
  if (!r.ok) throw new Error('firebase ' + r.status);
  return r.json();
}
async function fbPut(path, value) {
  const r = await fetch(`${FB}${path}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value)
  });
  if (!r.ok) throw new Error('firebase ' + r.status);
}
// Atomic "write only if still empty (or takeover allowed)" using Firebase ETags.
async function claim(path, value, canTakeOver) {
  const url = `${FB}${path}.json`;
  const g = await fetch(url, { headers: { 'X-Firebase-ETag': 'true' }, cache: 'no-store' });
  if (!g.ok) throw new Error('firebase ' + g.status);
  const etag = g.headers.get('ETag');
  const cur = await g.json();
  if (cur !== null && !(canTakeOver && canTakeOver(cur))) return { ok: false, cur };
  const w = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'if-match': etag },
    body: JSON.stringify(value)
  });
  if (w.status === 412) return { ok: false, cur: { state: 'SENDING', at: Date.now() } };
  if (!w.ok) throw new Error('firebase ' + w.status);
  return { ok: true };
}

function normPhone(p) {
  let d = String(p || '').replace(/[^\d]/g, '');
  if (d.startsWith('233') && d.length === 12) d = '0' + d.slice(3);
  return /^0\d{9}$/.test(d) ? d : '';
}

// Confirms with Moolre (server-side) that the MoMo payment for this order really succeeded.
async function moolrePaid(externalref) {
  const user = process.env.MOOLRE_API_USER, pubkey = process.env.MOOLRE_API_PUBKEY, account = process.env.MOOLRE_ACCOUNT;
  if (!user || !pubkey || !account || !externalref) return false;
  const r = await fetch('https://api.moolre.com/open/transact/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-USER': user, 'X-API-PUBKEY': pubkey },
    body: JSON.stringify({ type: 1, idtype: 1, id: String(externalref), accountnumber: account })
  });
  let j = null;
  try { j = await r.json(); } catch (e) { return false; }
  if (!j || !(j.status == 1)) return false;
  const d = j.data || {};
  return d.txstatus == 1 || String(d.status || '').toUpperCase() === 'SUCCESS' || String(d.status || '').toUpperCase() === 'PAID';
}

export default async function handler(req, res) {
  // Quick check: open https://YOUR-SITE/api/datamart/send in a browser.
  if (req.method === 'GET') {
    return res.status(200).json({
      deployed: true,
      keySet: !!process.env.DATAMART_API_KEY,
      paused: String(process.env.DATAMART_AUTO || '').toLowerCase() === 'off',
      baseUrl: DM_BASE
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST requests only' });

  const apiKey = process.env.DATAMART_API_KEY;
  if (!apiKey) return res.status(500).json({ state: 'SKIP', message: 'DATAMART_API_KEY is not set' });
  if (String(process.env.DATAMART_AUTO || '').toLowerCase() === 'off')
    return res.status(200).json({ state: 'SKIP', message: 'Auto-send is turned off' });

  const id = String((req.body && req.body.id) || '');
  const retry = !!(req.body && req.body.retry); // admin pressed "Retry DataMart" on a failed order
  if (!/^[A-Za-z0-9_-]{2,60}$/.test(id)) return res.status(400).json({ state: 'SKIP', message: 'Bad order id' });

  // Every answer is written to Vercel Logs so you can see why an order was or was not sent.
  const _json = res.json.bind(res);
  res.json = body => { console.log('datamart', id, JSON.stringify(body)); return _json(body); };

  try {
    const o = await fbGet('/dataOrders/' + id);
    if (!o) return res.status(404).json({ state: 'SKIP', message: 'Order not found' });

    // Already sent earlier: just tell the page so it can finish bookkeeping.
    if (o.dm && o.dm.state === 'SUCCESS') return res.status(200).json({ state: 'SUCCESS', message: 'Already sent' });
    if (o.dm && o.dm.state === 'FAILED' && !retry) return res.status(200).json({ state: 'FAILED', message: o.dm.message || 'Failed earlier' });

    if (o.status !== 'PENDING') return res.status(200).json({ state: 'SKIP', message: 'Order is not pending' });
    if (o.net !== 'MTN' || o.rewardRedeem) return res.status(200).json({ state: 'SKIP', message: 'Not an automatic MTN order' });

    // Only orders created after auto-send was switched on (never touch old manual backlog).
    const from = Number(await fbGet('/cfg/dmAutoFrom')) || 0;
    const created = Number(String(o.id).replace(/\D/g, '')) || 0;
    if (!from || created < from) return res.status(200).json({ state: 'SKIP', message: 'Order is older than auto-send start' });

    const m = /^\s*(\d+(?:\.\d+)?)\s*GB\s*$/i.exec(String(o.size || ''));
    const capacity = m ? Number(m[1]) : 0;
    if (!capacity || capacity > MAX_GB) return res.status(200).json({ state: 'SKIP', message: 'Size not supported for auto-send' });

    const phone = normPhone(o.phone);
    if (!phone) return res.status(200).json({ state: 'SKIP', message: 'Invalid phone number' });

    // Price must cover the bundle's base price in your own bundle list.
    let bundles = Object.values((await fbGet('/bundles')) || {}).filter(Boolean);
    if (!bundles.length) bundles = [{ net: 'MTN', size: '1GB', price: 4.5 }, { net: 'MTN', size: '2GB', price: 8.5 }];
    const b = bundles.find(x => x.net === 'MTN' && String(x.size).trim().toUpperCase() === String(o.size).trim().toUpperCase());
    if (!b || !(Number(o.price) >= Number(b.price) - 0.001))
      return res.status(200).json({ state: 'SKIP', message: 'Price check failed' });

    // MoMo orders: confirm the payment with Moolre, and make sure one payment buys only one order.
    if (o.moolre) {
      if (!(await moolrePaid(o.externalref))) return res.status(200).json({ state: 'SKIP', message: 'Payment not confirmed by Moolre' });
      const refKey = crypto.createHash('sha1').update(String(o.externalref)).digest('hex');
      const rc = await claim('/dmRefs/' + refKey, id, null);
      if (!rc.ok && rc.cur !== id) return res.status(200).json({ state: 'SKIP', message: 'Payment already used for another order' });
    } else if (o.guest || !o.user) {
      return res.status(200).json({ state: 'SKIP', message: 'Unpaid guest order' });
    }

    // Which attempt is this? A retry after a refusal needs a NEW idempotency key (DataMart would
    // otherwise replay the old refusal); an unanswered attempt must reuse its OLD key (no double send).
    const prev = o.dm || null;
    let attempt = 1;
    if (prev && prev.state === 'FAILED' && retry) attempt = (Number(prev.attempt) || 1) + 1;
    else if (prev && prev.state === 'SENDING') attempt = Number(prev.attempt) || 1;
    if (attempt > 5) return res.status(200).json({ state: 'SKIP', message: 'Too many attempts. Send this one from DataMart directly.' });
    const idemKey = attempt === 1 ? 'falcon-' + id : 'falcon-' + id + '-r' + attempt;

    // One sender per order.
    const c = await claim(
      '/dataOrders/' + id + '/dm',
      { state: 'SENDING', at: Date.now(), attempt },
      cur => cur && ((cur.state === 'SENDING' && Date.now() - Number(cur.at || 0) > STALE_MS) || (retry && cur.state === 'FAILED'))
    );
    if (!c.ok) return res.status(200).json({ state: 'BUSY', message: 'Another request is sending this order' });

    // Call DataMart. Same idempotency key on every retry => DataMart never delivers twice.
    let dmRes, text, j = null;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 25000);
      dmRes = await fetch(DM_BASE + '/purchase', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'X-Idempotency-Key': idemKey },
        body: JSON.stringify({ phoneNumber: phone, network: 'YELLO', capacity: String(capacity), gateway: 'wallet' }),
        signal: ctrl.signal
      });
      clearTimeout(t);
      text = await dmRes.text();
      try { j = JSON.parse(text); } catch (e) { j = null; }
    } catch (err) {
      // Network error / timeout: outcome unknown. Leave the claim as SENDING; a retry reuses the idempotency key.
      return res.status(200).json({ state: 'BUSY', message: 'No answer from DataMart, will retry' });
    }

    if (dmRes.status >= 500) return res.status(200).json({ state: 'BUSY', message: 'DataMart error, will retry' });

    const d = (j && j.data) || {};
    if (dmRes.ok && j && j.status === 'success') {
      await fbPut('/dataOrders/' + id + '/dm', {
        state: 'SUCCESS', at: Date.now(), attempt,
        orderReference: d.orderReference || '', purchaseId: d.purchaseId || '',
        orderStatus: d.orderStatus || '', cost: d.price != null ? d.price : null
      });
      return res.status(200).json({
        state: 'SUCCESS', fresh: true, message: 'Sent to DataMart',
        balance: d.balanceAfter != null ? Number(d.balanceAfter) : null,
        balanceBefore: d.balanceBefore != null ? Number(d.balanceBefore) : null
      });
    }

    const message = String((j && (j.message || j.error)) || ('DataMart HTTP ' + dmRes.status)).slice(0, 200);
    await fbPut('/dataOrders/' + id + '/dm', { state: 'FAILED', at: Date.now(), attempt, message, http: dmRes.status });
    return res.status(200).json({ state: 'FAILED', fresh: true, message });
  } catch (err) {
    console.error('datamart send error:', err);
    return res.status(200).json({ state: 'BUSY', message: 'Server error, will retry' });
  }
}
