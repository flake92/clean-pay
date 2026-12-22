/** Status 0: no answer. The body is read only from a 200. */
export async function postSignIn(path: string, body: object) {
  try {
    const response = await fetch(path, { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    return { status: response.status, body: response.status === 200 ? await response.json() as Record<string, unknown> : null };
  } catch { return { status: 0, body: null }; }
}
