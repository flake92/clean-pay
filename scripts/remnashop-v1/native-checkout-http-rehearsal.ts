import { handleNativeCheckout, type NativeCheckoutHttpDependencies } from "../../src/backend/integrations/remnashop/native-checkout-http";

type Dependencies = Omit<NativeCheckoutHttpDependencies, "profile"> & Pick<Partial<NativeCheckoutHttpDependencies>, "profile">;

/** Test composition only; never expose this fixture via an application route. */
export async function nativeCheckoutHttpRehearsal(request: Request, deps: Dependencies) {
  if (process.env.NODE_ENV !== "test") {
    return Response.json({ outcome: "disabled" }, { status: 404, headers: { "cache-control": "no-store" } });
  }
  return handleNativeCheckout(request, {
    ...deps,
    profile: deps.profile ?? { currency: "USD", gateway: "HELEKET" },
  });
}
