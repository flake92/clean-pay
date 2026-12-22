import { createHash } from "node:crypto";
import { Client } from "pg";
import { handleNativeCheckout } from "@/backend/integrations/remnashop/native-checkout-http";
import { makeNativeOrderRehearsalJournal } from "@/backend/integrations/remnashop/native-order-rehearsal-journal";
import { isolatedReleaseCabinetEnabled } from "@/shared/edge/native-cabinet-preview";
import {
  credentialedFetch, getEnv, loadNativeSession, nativeCabinetReadSessionEnabled,
  nativeOrigin, readNativeSessionHandle, validateRequestSource,
} from "./remnashop-v1-runtime";

const database = "cleanpay_release_checkout";
const role = "cleanpay_release_checkout_app";
const fixtureOwner = "cabinet-owner@example.com";
const nativeReads = new Set(["/api/v1/plans/catalog", "/api/v1/checkout/methods"]);
const nativeWrites = new Set(["/api/v1/checkout/quote", "/api/v1/checkout"]);
const ownOrderPath = /^\/api\/v1\/transactions\/me\/[1-9][0-9]{0,15}$/u;

function connectionString() {
  try {
    const url = new URL(process.env.CLEAN_PAY_V1_RELEASE_CHECKOUT_DB_URL ?? "");
    if (url.protocol === "postgresql:" && url.hostname === "postgres" && url.port === "5432"
      && url.username === role && /^[a-f0-9]{64}$/u.test(url.password)
      && url.pathname === "/" + database && !url.search && !url.hash) return url.href;
  } catch { /* Deny invalid or missing fixture connection. */ }
  return null;
}

function allowedReleaseCheckout() {
  return isolatedReleaseCabinetEnabled(process.env)
    && process.env.CLEAN_PAY_V1_ISOLATED_RELEASE_CHECKOUT === "true"
    && nativeCabinetReadSessionEnabled();
}

/** The opaque scope namespaces browser retries; it is never used for authorization. */
export async function releaseCabinetCheckoutProps(request: Request) {
  if (!allowedReleaseCheckout() || !connectionString()) return null;
  const match = /^(\d{1,10}):(\d{1,10}):(\d{1,16})$/u.exec(process.env.CLEAN_PAY_V1_RELEASE_CHECKOUT_OFFER ?? "");
  if (!match) return null;
  const [planId, durationDays, amountMinor] = match.slice(1).map(Number);
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 1
    || planId < 1 || planId > 2147483647 || durationDays < 1 || durationDays > 2147483647) return null;
  const handle = readNativeSessionHandle(request);
  if (!handle) return null;
  try {
    const actor = await loadNativeSession(nativeOrigin(), handle);
    if (!actor || actor.canonicalEmail !== fixtureOwner) return null;
    const sessionScope = createHash("sha256").update("release-cabinet-checkout:").update(handle).digest("hex").slice(0, 32);
    return { enabled: true, sessionScope, selection: { planId, durationDays, amountMinor } };
  } catch {
    return null;
  }
}

function empty(status: number) {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

/** CI-only write exercise: requires the pinned cabinet stand, synthetic owner and dedicated database. */
export async function releaseCabinetCheckout(request: Request) {
  if (!allowedReleaseCheckout()) return empty(404);
  const connection = connectionString();
  if (!connection) return empty(404);
  const validateSource = (r: Request) => validateRequestSource({ headers: r.headers, trustedAppUrl: getEnv().publicAppUrl }).ok;
  if (!validateSource(request)) return empty(403);
  const handle = readNativeSessionHandle(request);
  if (!handle) return empty(401);
  const origin = nativeOrigin();

  const client = new Client({ connectionString: connection, statement_timeout: 3000,
    query_timeout: 4000, connectionTimeoutMillis: 2500, application_name: "cleanpay-release-checkout-fixture" });
  try {
    const actor = await loadNativeSession(origin, handle);
    if (!actor || actor.canonicalEmail !== fixtureOwner) return empty(401);
    await client.connect();
    const identity = await client.query("SELECT current_database() AS database, current_user AS role");
    if (identity.rows.length !== 1 || identity.rows[0].database !== database || identity.rows[0].role !== role) {
      return empty(503);
    }
    const journal = makeNativeOrderRehearsalJournal(async (sql, values) => (await client.query(sql, [...values])).rows,
      "release-cabinet-fixture");
    return await handleNativeCheckout(request, {
      profile: { currency: "RUB", gateway: "YOOKASSA" },
      validateSource,
      authorize: async () => ({ userId: actor.userId, accessToken: actor.accessToken }),
      isCurrent: async () => {
        const current = await loadNativeSession(origin, handle);
        return !!current && current.userId === actor.userId && current.canonicalEmail === actor.canonicalEmail
          && current.accessToken === actor.accessToken;
      },
      send: (path, token, init) => {
        if (token !== actor.accessToken || !(init.method === "GET" && (nativeReads.has(path) || ownOrderPath.test(path))
          || init.method === "POST" && nativeWrites.has(path))) throw Error("Unexpected fixture request");
        return credentialedFetch(new URL(path, origin), {
          ...init, cache: "no-store", headers: { authorization: "Bearer " + token,
            ...(init.body ? { "content-type": "application/json" } : {}) },
        });
      },
      journal, findOperation: journal.findOperation,
    });
  } catch {
    return empty(503);
  } finally {
    try { await client.end(); } catch { /* Closing cannot reopen a dispatch reservation. */ }
  }
}
