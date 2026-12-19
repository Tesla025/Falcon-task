// api/notify.js
// Sends a Telegram message to you. The bot token stays here on the server.
//
// Vercel environment variables (both required):
//   TELEGRAM_BOT_TOKEN   the NEW token from BotFather
//   TELEGRAM_CHAT_ID     your chat id

const hits = new Map(); // best-effort rate limit per visitor

export default async function handler(req, res) {
  // Quick check: open https://YOUR-SITE/api/notify in a browser to see this.
  if (req.method === 'GET') {
    return res.status(200).json({
      deployed: true,
      tokenSet: !!process.env.TELEGRAM_BOT_TOKEN,
      chatSet: !!process.env.TELEGRAM_CHAT_ID
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false });

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return res.status(200).json({ ok: false, error: 'Telegram not configured' });

  // Only accept calls that come from your own website.
  const from = req.headers.origin || req.headers.referer || '';
  try {
    if (new URL(from).host !== req.headers.host) return res.status(403).json({ ok: false });
  } catch (e) {
    return res.status(403).json({ ok: false });
  }

  // Max 30 messages per minute per visitor, so nobody can flood your Telegram.
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= 30) return res.status(429).json({ ok: false });
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();

  const text = String((req.body && req.body.text) || '').slice(0, 3500);
  if (!text) return res.status(400).json({ ok: false });

  try {
    const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true })
    });
    let j = {};
    try { j = await r.json(); } catch (e) {}
    if (!r.ok) console.error('Telegram error:', r.status, j.description);
    return res.status(200).json({ ok: r.ok, error: r.ok ? undefined : j.description });
  } catch (e) {
    console.error('Telegram request failed:', e);
    return res.status(200).json({ ok: false });
  }
}
