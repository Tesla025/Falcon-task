export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST requests only" });
  }

  const user = process.env.MOOLRE_API_USER;
  const pubkey = process.env.MOOLRE_API_PUBKEY;
  const account = process.env.MOOLRE_ACCOUNT;

  if (!user || !pubkey || !account) {
    return res.status(500).json({
      error: "Moolre environment variables are missing"
    });
  }

  const path = Array.isArray(req.query.path)
    ? req.query.path.join("/")
    : req.query.path;

  const endpoints = {
    payment: "/open/transact/payment",
    status: "/open/transact/status"
  };

  const endpoint = endpoints[path];

  if (!endpoint) {
    return res.status(404).json({ error: "Invalid Moolre endpoint" });
  }

  const body = req.body || {};
  let payload;

  if (path === "payment") {
    const amount = Number(body.amount);

    if (
      body.type !== 1 ||
      !["MTN", "TELECEL", "AT"].includes(
        String(body.channel || "").toUpperCase()
      ) ||
      body.currency !== "GHS" ||
      !/^0\d{9}$/.test(String(body.payer || "")) ||
      !Number.isFinite(amount) ||
      amount < 1 ||
      amount > 1000 ||
      !body.externalref
    ) {
      return res.status(400).json({
        error: "Invalid payment details"
      });
    }

    payload = {
      type: 1,
      channel: String(body.channel).toUpperCase(),
      currency: "GHS",
      payer: body.payer,
      amount: amount.toFixed(2),
      externalref: String(body.externalref),
      accountnumber: account,
      reference: String(body.reference || "Falcon Task deposit").slice(0, 100)
    };

    if (body.otpcode) {
      if (!/^\d{4,8}$/.test(String(body.otpcode))) {
        return res.status(400).json({ error: "Invalid OTP format" });
      }
      payload.otpcode = String(body.otpcode);
    }
  } else {
    if (
      Number(body.type) !== 1 ||
      Number(body.idtype) !== 1 ||
      !body.id
    ) {
      return res.status(400).json({
        error: "Invalid payment status request"
      });
    }

    payload = {
      type: 1,
      idtype: 1,
      id: String(body.id),
      accountnumber: account
    };
  }

  try {
    const headers = {
      "Content-Type": "application/json",
      "X-API-USER": user,
      "X-API-PUBKEY": pubkey
    };

    const idempotencyKey = req.headers["idempotency-key"];

    if (path === "payment" && idempotencyKey) {
      headers["Idempotency-Key"] = String(idempotencyKey).slice(0, 128);
    }

    const response = await fetch(
      "https://api.moolre.com" + endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload)
      }
    );

    const result = await response.json();

    return res.status(response.status).json(result);

  } catch (error) {
    console.error("Moolre server error:", error);

    return res.status(502).json({
      error: "Could not connect to Moolre"
    });
  }
}
