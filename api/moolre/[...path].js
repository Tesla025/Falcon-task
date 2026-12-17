// api/moolre/[...path].js - FIXED VERSION
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST requests only' });

  const user = process.env.MOOLRE_API_USER;
  const pubkey = process.env.MOOLRE_API_PUBKEY;
  const account = process.env.MOOLRE_ACCOUNT;

  if (!user || !pubkey || !account) {
    return res.status(500).json({ error: 'Moolre environment variables are missing' });
  }

  // FIX 1: Get path from query OR from URL - works even if Vercel no pass query
  let rawPath = '';
  if (Array.isArray(req.query.path)) rawPath = req.query.path.join('/');
  else if (req.query.path) rawPath = String(req.query.path);
  else {
    // fallback: /api/moolre/payment -> payment
    const url = req.url || '';
    rawPath = url.split('?')[0].replace('/api/moolre/', '').replace('/api/moolre', '');
  }
  const path = String(rawPath || '').toLowerCase();
  console.log('Moolre path received:', path, 'URL:', req.url);

  // FIX 2: Accept payment / status in ANY form
  let endpoint = '';
  if (path.includes('payment')) endpoint = '/open/transact/payment';
  else if (path.includes('status')) endpoint = '/open/transact/status';
  else return res.status(404).json({ error: 'Invalid Moolre endpoint: ' + path });

  const body = req.body || {};
  let payload;

  if (endpoint.includes('payment')) {
    // FIX 3: Make validation soft - accept string or number
    const amount = Number(body.amount);
    const channel = String(body.channel || '').toUpperCase();
    const payer = String(body.payer || '').replace(/\s/g, '');

    if (!['MTN', 'TELECEL', 'AT'].includes(channel)) {
      return res.status(400).json({ error: 'Invalid channel: ' + body.channel });
    }
    if (!/^0\d{9}$/.test(payer)) {
      return res.status(400).json({ error: 'Invalid payer number: ' + payer });
    }
    if (!Number.isFinite(amount) || amount < 1 || amount > 5000) {
      return res.status(400).json({ error: 'Invalid amount: ' + body.amount });
    }
    if (!body.externalref) {
      return res.status(400).json({ error: 'Missing externalref' });
    }

    payload = {
      type: 1,
      channel: channel,
      currency: 'GHS',
      payer: payer,
      amount: amount.toFixed(2),
      externalref: String(body.externalref),
      accountnumber: account,
      reference: String(body.reference || 'Falcon Task deposit').slice(0, 100)
    };
    if (body.otpcode) payload.otpcode = String(body.otpcode);
  } else {
    // status
    if (!body.id) return res.status(400).json({ error: 'Invalid payment status request - missing id' });
    payload = {
      type: 1,
      idtype: 1,
      id: String(body.id),
      accountnumber: account
    };
  }

  try {
    const headers = {
      'Content-Type': 'application/json',
      'X-API-USER': user,
      'X-API-PUBKEY': pubkey
    };
    const idem = req.headers['idempotency-key'];
    if (endpoint.includes('payment') && idem) headers['Idempotency-Key'] = String(idem).slice(0, 128);

    const response = await fetch('https://api.moolre.com' + endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });

    const text = await response.text();
    let result = null;
    try { result = JSON.parse(text); } catch(e) { result = { raw: text }; }
    console.log('Moolre response:', response.status, result);
    return res.status(response.status).json(result);
  } catch (error) {
    console.error('Moolre server error:', error);
    return res.status(502).json({ error: 'Could not connect to Moolre' });
  }
}
