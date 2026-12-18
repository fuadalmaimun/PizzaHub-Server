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

// bKash tokens last about an hour, and bKash allows only a few grant
// calls per hour — going over blocks the app. On Vercel every request
// can land on a fresh server instance, so an in-memory cache alone
// grants far too often. We therefore also keep the token in MongoDB
// (shared by all instances) when index.js gives us a collection.
let cachedToken = null;
let cachedTokenExpiresAt = 0;
let tokenStore = null;

export function setBkashTokenStore(collection) {
  tokenStore = collection;
}

async function readStoredToken() {
  if (!tokenStore) return null;
  try {
    const doc = await tokenStore.findOne({ _id: "bkashToken" });
    if (doc?.token && doc.expiresAt > Date.now() + 60_000) return doc;
  } catch {
    // A cache read problem must never break a payment; grant instead.
  }
  return null;
}

async function saveStoredToken(token, expiresAt) {
  if (!tokenStore) return;
  try {
    await tokenStore.updateOne(
      { _id: "bkashToken" },
      { $set: { token, expiresAt } },
      { upsert: true },
    );
  } catch {
    // Same as above: caching is best-effort only.
  }
}

async function clearStoredToken() {
  cachedToken = null;
  cachedTokenExpiresAt = 0;
  if (!tokenStore) return;
  try {
    await tokenStore.deleteOne({ _id: "bkashToken" });
  } catch {
    // Ignore — the next grant overwrites it anyway.
  }
}

// Safe diagnostic log: bKash status fields only, never tokens/secrets.
function logBkashResult(path, httpStatus, data) {
  const line = {
    path,
    httpStatus,
    statusCode: data?.statusCode ?? null,
    statusMessage: data?.statusMessage ?? null,
    transactionStatus: data?.transactionStatus ?? null,
  };
  if (data?.statusCode && data.statusCode !== "0000") {
    console.error("bKash API error:", JSON.stringify(line));
  } else {
    console.log("bKash API result:", JSON.stringify(line));
  }
}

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
  logBkashResult(path, response.status, data);
  if (!response.ok) {
    const error = new Error(
      data.statusMessage || `bKash request failed (${response.status})`,
    );
    error.statusCode = data.statusCode || String(response.status);
    throw error;
  }
  return data;
}

async function grantBkashToken() {
  const config = bkashConfig();
  const data = await bkashFetch("/tokenized/checkout/token/grant", {
    headers: { username: config.username, password: config.password },
    body: { app_key: config.appKey, app_secret: config.appSecret },
  });
  if (!data.id_token) {
    const error = new Error(data.statusMessage || "bKash token grant failed");
    error.statusCode = data.statusCode || null;
    throw error;
  }
  cachedToken = data.id_token;
  cachedTokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  await saveStoredToken(cachedToken, cachedTokenExpiresAt);
  return cachedToken;
}

async function getBkashToken() {
  if (cachedToken && Date.now() < cachedTokenExpiresAt - 60_000) {
    return cachedToken;
  }
  const stored = await readStoredToken();
  if (stored) {
    cachedToken = stored.token;
    cachedTokenExpiresAt = stored.expiresAt;
    return cachedToken;
  }
  return grantBkashToken();
}

async function authHeaders() {
  const config = bkashConfig();
  return {
    Authorization: await getBkashToken(),
    "X-APP-Key": config.appKey,
  };
}

// True when bKash rejected our token (expired/invalid), so one retry
// with a fresh grant is worthwhile.
function isTokenError(dataOrError) {
  const text = `${dataOrError?.statusCode || ""} ${
    dataOrError?.statusMessage || dataOrError?.message || ""
  }`.toLowerCase();
  return (
    text.includes("token") ||
    text.includes("unauthorized") ||
    text.includes("invalid app") ||
    text.startsWith("401")
  );
}

// Runs an authenticated bKash call; if the token was rejected, clears
// the cached token, grants a fresh one, and retries exactly once.
async function authedBkashCall(path, body) {
  try {
    const data = await bkashFetch(path, {
      headers: await authHeaders(),
      body,
    });
    if (data.statusCode && data.statusCode !== "0000" && isTokenError(data)) {
      throw Object.assign(new Error(data.statusMessage || "token rejected"), {
        statusCode: data.statusCode,
        retryWithFreshToken: true,
      });
    }
    return data;
  } catch (error) {
    if (!error.retryWithFreshToken && !isTokenError(error)) throw error;
    console.error("bKash token rejected, granting a fresh one and retrying");
    await clearStoredToken();
    const config = bkashConfig();
    return bkashFetch(path, {
      headers: {
        Authorization: await grantBkashToken(),
        "X-APP-Key": config.appKey,
      },
      body,
    });
  }
}

// Creates a payment and returns { paymentID, bkashURL }.
// mode "0011" = tokenized checkout without agreement (one-time payment).
export async function createBkashPayment({ amount, invoiceNumber, payerReference, callbackURL }) {
  const data = await authedBkashCall("/tokenized/checkout/create", {
    mode: "0011",
    payerReference,
    callbackURL,
    amount: Number(amount).toFixed(2),
    currency: "BDT",
    intent: "sale",
    merchantInvoiceNumber: invoiceNumber,
  });
  if (!data.paymentID || !data.bkashURL) {
    const error = new Error(
      data.statusMessage || "bKash could not create the payment",
    );
    error.statusCode = data.statusCode || null;
    throw error;
  }
  return data;
}

// Finalises a payment after the customer approved it on the bKash page.
export async function executeBkashPayment(paymentID) {
  return authedBkashCall("/tokenized/checkout/execute", { paymentID });
}

// Checks the real status of a payment (used when execute is unclear).
export async function queryBkashPayment(paymentID) {
  return authedBkashCall("/tokenized/checkout/payment/status", { paymentID });
}
