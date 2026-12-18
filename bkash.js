// bKash Tokenized Checkout (without agreement) — sandbox first.
// Docs: https://developer.bka.sh/v2/docs/tokenized-without-agreement
//
// Flow: grant token -> create payment -> send customer to bkashURL ->
// bKash calls our callback -> execute payment -> only then mark order paid.
//
// All credentials come from server environment variables only.
// Never hardcode them and never put them in the frontend.

const SANDBOX_BASE_URL = "https://tokenized.sandbox.bka.sh/v1.2.0-beta";

function bkashConfig() {
  return {
    baseUrl: (process.env.BKASH_BASE_URL || SANDBOX_BASE_URL).replace(/\/$/, ""),
    appKey: process.env.BKASH_APP_KEY,
    appSecret: process.env.BKASH_APP_SECRET,
    username: process.env.BKASH_USERNAME,
    password: process.env.BKASH_PASSWORD,
  };
}

// True only when every bKash env var is present on the server.
export function isBkashConfigured() {
  const config = bkashConfig();
  return Boolean(
    config.appKey && config.appSecret && config.username && config.password,
  );
}

// bKash tokens last about an hour, so cache one and reuse it.
// (bKash allows only a few grant calls per hour.)
let cachedToken = null;
let cachedTokenExpiresAt = 0;

async function bkashFetch(path, { headers = {}, body } = {}) {
  const { baseUrl } = bkashConfig();
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body ?? {}),
    // bKash documents a 30 second timeout for every API call.
    signal: AbortSignal.timeout(30000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.statusMessage || `bKash request failed (${response.status})`);
  }
  return data;
}

async function getBkashToken() {
  if (cachedToken && Date.now() < cachedTokenExpiresAt - 60_000) {
    return cachedToken;
  }
  const config = bkashConfig();
  const data = await bkashFetch("/tokenized/checkout/token/grant", {
    headers: { username: config.username, password: config.password },
    body: { app_key: config.appKey, app_secret: config.appSecret },
  });
  if (!data.id_token) {
    throw new Error(data.statusMessage || "bKash token grant failed");
  }
  cachedToken = data.id_token;
  cachedTokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  return cachedToken;
}

async function authHeaders() {
  const config = bkashConfig();
  return {
    Authorization: await getBkashToken(),
    "X-APP-Key": config.appKey,
  };
}

// Creates a payment and returns { paymentID, bkashURL }.
// mode "0011" = tokenized checkout without agreement (one-time payment).
export async function createBkashPayment({ amount, invoiceNumber, payerReference, callbackURL }) {
  const data = await bkashFetch("/tokenized/checkout/create", {
    headers: await authHeaders(),
    body: {
      mode: "0011",
      payerReference,
      callbackURL,
      amount: Number(amount).toFixed(2),
      currency: "BDT",
      intent: "sale",
      merchantInvoiceNumber: invoiceNumber,
    },
  });
  if (!data.paymentID || !data.bkashURL) {
    throw new Error(data.statusMessage || "bKash could not create the payment");
  }
  return data;
}

// Finalises a payment after the customer approved it on the bKash page.
export async function executeBkashPayment(paymentID) {
  return bkashFetch("/tokenized/checkout/execute", {
    headers: await authHeaders(),
    body: { paymentID },
  });
}

// Checks the real status of a payment (used when execute is unclear).
export async function queryBkashPayment(paymentID) {
  return bkashFetch("/tokenized/checkout/payment/status", {
    headers: await authHeaders(),
    body: { paymentID },
  });
}
