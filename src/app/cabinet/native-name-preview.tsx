"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
import { nativeOwnName } from "@/shared/edge/native-name-preview";

const route = "/auth/v1/session/profile-name";
const unknown = "Не удалось подтвердить сохранение. Загрузите имя заново перед повторной попыткой.";

export function NativeNamePreview() {
  const operation = useRef<AbortController | null>(null);
  const [name, setName] = useState("");
  const [draft, setDraft] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    function discard() {
      operation.current?.abort();
      operation.current = null;
      setName(""); setDraft(""); setLoaded(false); setPending(false); setMessage("");
    }
    function hide() { if (document.visibilityState === "hidden") discard(); }
    window.addEventListener("pagehide", discard);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", discard);
      document.removeEventListener("visibilitychange", hide);
      operation.current?.abort();
      operation.current = null;
    };
  }, []);

  async function fetchName(value?: string) {
    if (operation.current || document.visibilityState !== "visible") return;
    const token = new AbortController();
    operation.current = token;
    const current = () => operation.current === token && !token.signal.aborted;
    setPending(true); setMessage("");
    if (value === undefined) { setName(""); setDraft(""); setLoaded(false); }
    try {
      const response = await fetch(route, {
        method: value === undefined ? "POST" : "PATCH",
        signal: AbortSignal.any([token.signal, AbortSignal.timeout(10_000)]),
        credentials: "same-origin", redirect: "error", cache: "no-store",
        ...(value === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify({ name: value }) }),
      });
      const result: unknown = response.status === 200 ? await response.json() : null;
      if (!current() || document.visibilityState !== "visible") return;
      if (typeof result === "object" && result !== null && "name" in result
        && typeof result.name === "string" && result.name.length > 0 && result.name.length <= 512) {
        setName(result.name); setDraft(result.name); setLoaded(true);
        if (value !== undefined) setMessage("Сохранённое имя проверено.");
      } else {
        setLoaded(false); setName(""); setDraft("");
        setMessage(value === undefined ? "Не удалось загрузить имя." : unknown);
      }
    } catch {
      if (current()) {
        setLoaded(false); setName(""); setDraft("");
        setMessage(value === undefined ? "Не удалось загрузить имя." : unknown);
      }
    } finally { if (current()) { operation.current = null; setPending(false); } }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = nativeOwnName.safeParse(draft);
    if (loaded && parsed.success && parsed.data !== name) void fetchName(parsed.data);
  }

  return <section aria-label="Имя профиля">
    <h2>Имя профиля</h2>
    <p>Меняется только отображаемое имя.</p>
    <Button type="button" disabled={pending} onClick={() => fetchName()}>Загрузить имя</Button>
    {loaded ? <form onSubmit={submit}>
      <label>Отображаемое имя<InputText type="text" name="display-name" autoComplete="name" maxLength={64} value={draft} disabled={pending}
        onChange={event => setDraft(event.currentTarget.value)} /></label>
      <Button type="submit" disabled={pending || !nativeOwnName.safeParse(draft).success || draft.trim() === name}>Сохранить имя</Button>
    </form> : null}
    {message ? <p role="status">{message}</p> : null}
  </section>;
}
