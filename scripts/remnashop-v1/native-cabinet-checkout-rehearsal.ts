import { loadNativeSession, nativeSessionEnabled, readNativeSessionHandle } from "../../src/backend/integrations/remnashop/native-cabinet-session";
import { validateRequestSource } from "../../src/backend/security/csrf";
import { nativeCheckoutHttpRehearsal } from "./native-checkout-http-rehearsal";

type Checkout = Parameters<typeof nativeCheckoutHttpRehearsal>[1];
type FixtureTransport = (target: URL, accessToken: string, init: Parameters<Checkout["send"]>[2]) => Promise<Response>;

const paths: Record<string, "GET" | "POST"> = {
  "/api/v1/plans/catalog": "GET",
  "/api/v1/checkout/methods": "GET",
  "/api/v1/checkout/quote": "POST",
  "/api/v1/checkout": "POST",
};

function exactLoopback(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "127.0.0.1" && url.port
      && url.href === url.origin + "/" ? url : null;
  } catch {
    return null;
  }
}
function empty(status: number) {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

/** Cabinet test composition, not an app route. It deliberately has no default network transport. */
export function makeNativeCabinetCheckoutRehearsal(deps: {
  cabinetOrigin: string;
  syntheticNativeOrigin: string;
  transport: FixtureTransport;
  journal: Checkout["journal"];
  findOperation: Checkout["findOperation"];
}): (request: Request) => Promise<Response> {
  const cabinetOrigin = exactLoopback(deps.cabinetOrigin);
  const nativeOrigin = exactLoopback(deps.syntheticNativeOrigin);
  const { transport, journal, findOperation } = deps;
  return async request => {
    if (process.env.NODE_ENV !== "test" || process.env.CLEAN_PAY_V1_CABINET_ORDER_FIXTURE !== "true"
      || !nativeSessionEnabled() || !cabinetOrigin || !nativeOrigin
      || cabinetOrigin.origin === nativeOrigin.origin) return empty(404);
    const received = new URL(request.url);
    if (received.origin !== cabinetOrigin.origin) return empty(403);
    if (received.pathname !== "/cabinet/checkout/rehearsal") return empty(404);
    const handle = readNativeSessionHandle(request);
    let initial: Awaited<ReturnType<typeof loadNativeSession>> = null;
    return nativeCheckoutHttpRehearsal(request, {
      profile: { currency: "RUB", gateway: "YOOKASSA" },
      validateSource: r => validateRequestSource({
        headers: r.headers, trustedAppUrl: cabinetOrigin.origin,
      }).ok,
      authorize: async () => {
        initial = handle ? await loadNativeSession(nativeOrigin, handle) : null;
        return initial ? { userId: initial.userId, accessToken: initial.accessToken } : null;
      },
      isCurrent: async (_, session) => {
        const current = handle ? await loadNativeSession(nativeOrigin, handle) : null;
        return !!current && !!initial && current.userId === session.userId
          && current.accessToken === session.accessToken && current.canonicalEmail === initial.canonicalEmail;
      },
      send: (path, token, init) => {
        const allowed = Object.hasOwn(paths, path) && paths[path] === init.method
          || init.method === "GET" && /^\/api\/v1\/transactions\/me\/[1-9][0-9]{0,15}$/u.test(path);
        if (!allowed) throw new Error("Unrecognized isolated checkout request");
        return transport(new URL(path, nativeOrigin), token, init);
      },
      journal, findOperation,
    });
  };
}
