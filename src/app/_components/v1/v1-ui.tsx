"use client";

import qrcode from "qrcode-generator";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";

type Tone = "glass" | "accent" | "primary" | "danger" | "plain";
export const buttonClass = (tone: Tone = "glass", extra = "") => `cab-btn is-${tone} ${extra}`.trim();

export function Icon({ name }: { name: string }) {
  return <i aria-hidden="true" className={`pi pi-${name}`} />;
}
export function Btn({ tone, icon, busy = false, className, children, disabled, type = "button", ...rest }:
  ButtonHTMLAttributes<HTMLButtonElement> & { tone?: Tone; icon?: string; busy?: boolean }) {
  return (
    <button {...rest} type={type} disabled={disabled || busy} aria-busy={busy || undefined} className={buttonClass(tone, className)}>
      {busy ? <Icon name="spin pi-spinner" /> : icon ? <Icon name={icon} /> : null}{children}
    </button>
  );
}

export function Card({ title, icon, children, action, className = "" }: { title?: ReactNode; icon?: string; children: ReactNode; action?: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section className={`cab-card ${className}`.trim()} aria-labelledby={title ? id : undefined}>
      {title || action ? <div className="cab-card__head">{icon ? <span className="cab-dot"><Icon name={icon} /></span> : null}{title ? <h2 id={id}>{title}</h2> : <span />}{action}</div> : null}
      {children}
    </section>
  );
}
/** A line of a list: icon, text, what can be done. With onClick the whole line is the button. */
export function Row({ icon, title, hint, action, onClick }: { icon?: ReactNode; title: ReactNode; hint?: ReactNode; action?: ReactNode; onClick?(): void }) {
  const text = (
    <>
      {icon ? <span className="cab-dot">{icon}</span> : null}
      <span className="cab-row__text"><span>{title}</span>{hint ? <small>{hint}</small> : null}</span>
    </>
  );
  return (
    <li className="cab-row">
      {onClick ? <button type="button" className="cab-row__main" onClick={onClick}>{text}<Icon name="chevron-right" /></button>
        : <div className="cab-row__main">{text}</div>}
      {action}
    </li>
  );
}
export function Tile({ value, icon, label, onClick }: { value?: ReactNode; icon?: string; label: string; onClick?(): void }) {
  const inside = <>{icon ? <span className="cab-dot is-accent"><Icon name={icon} /></span> : <strong>{value}</strong>}<span>{label}</span></>;
  return onClick ? <button type="button" className="cab-tile" onClick={onClick}>{inside}</button> : <div className="cab-tile">{inside}</div>;
}
export function FormMessage({ text, tone = "error" }: { text: string; tone?: "error" | "success" }) {
  if (!text) return null;
  return <p className={`cab-note is-${tone}`} role={tone === "error" ? "alert" : "status"}>{text}</p>;
}
export function Loading({ label, blocks = 1 }: { label: string; blocks?: number }) {
  return (
    <div role="status" className="cab-stack"><span className="cab-hidden">{label}</span>
      {Array.from({ length: blocks }, (_, index) => <div key={index} className="cab-skeleton" />)}</div>
  );
}

export function Dialog({ title, icon, onClose, children, actions }: {
  title: string; icon?: string; onClose(): void; children?: ReactNode; actions?: ReactNode;
}) {
  const box = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = box.current;
    if (!dialog) return;
    // The browser itself keeps the focus inside and gives it back; an old one just shows the window.
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => { if (typeof dialog.close === "function") dialog.close(); };
  }, []);
  return (
    <dialog ref={box} className="cab-dialog" aria-labelledby={id} onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="cab-dialog__box">
        <header>{icon ? <span className="cab-dot"><Icon name={icon} /></span> : null}<h2 id={id}>{title}</h2>
          <button type="button" className="cab-round is-plain" aria-label="Закрыть" onClick={onClose}><Icon name="times" /></button></header>
        {children ? <div className="cab-dialog__body">{children}</div> : null}
        {actions ? <footer>{actions}</footer> : null}
      </div>
    </dialog>
  );
}

type Question = { title: string; text: string; action: string; danger?: boolean };
/** ask() resolves to the customer's answer; render the second value anywhere in the component. */
export function useConfirm(): [(question: Question) => Promise<boolean>, ReactNode] {
  const [open, setOpen] = useState<{ question: Question; answer(yes: boolean): void } | null>(null);
  const ask = useCallback((question: Question) => new Promise<boolean>(resolve => {
    setOpen({ question, answer: yes => { setOpen(null); resolve(yes); } });
  }), []);
  return [ask, open ? (
    <Dialog title={open.question.title} icon="exclamation-triangle" onClose={() => open.answer(false)} actions={<>
      <Btn onClick={() => open.answer(false)}>Отмена</Btn>
      <Btn tone={open.question.danger ? "danger" : "accent"} onClick={() => open.answer(true)}>{open.question.action}</Btn>
    </>}><p>{open.question.text}</p></Dialog>
  ) : null];
}

export async function copyText(value: string) {
  try { await navigator.clipboard.writeText(value); return true; } catch { return false; }
}
/** A link to take away. If the browser refuses to copy, the text stays selectable. */
export function CopyField({ value, hint, label }: { value: string; hint?: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="cab-copy">
      <label><input readOnly value={value} aria-label={label} onFocus={event => event.currentTarget.select()} />{hint ? <small>{hint}</small> : null}</label>
      <button type="button" className="cab-round is-plain" aria-label={copied ? "Скопировано" : `Скопировать: ${label}`}
        onClick={async () => setCopied(await copyText(value))}><Icon name={copied ? "check" : "copy"} /></button>
    </div>
  );
}

export function Qr({ text, label }: { text: string; label: string }) {
  const { path, size } = useMemo(() => {
    const code = qrcode(0, "M");
    code.addData(text);
    code.make();
    const count = code.getModuleCount();
    let drawn = "";
    for (let row = 0; row < count; row += 1) {
      for (let column = 0; column < count; column += 1) if (code.isDark(row, column)) drawn += `M${column + 4} ${row + 4}h1v1h-1z`;
    }
    return { path: drawn, size: count + 8 }; // a scanner needs four empty modules around
  }, [text]);
  return <svg className="cab-qr" role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges"><path fill="#fff" d={`M0 0h${size}v${size}H0z`} /><path d={path} /></svg>;
}
