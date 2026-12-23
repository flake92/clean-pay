"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";

import { PushReminder } from "@/frontend/components/push-reminder";
import { releaseDevicePush } from "@/frontend/lib/push-logout";
import { ConsentGate } from "./v1-consent";
import { v1Push } from "./v1-push";
import { forgetOverview, useOverview, type Overview } from "./v1-store";
import { rewardTerms } from "./v1-subscription";
import { Icon, useConfirm } from "./v1-ui";

export type FrameBrand = { name: string; logoUrl: string };

export const programOf = (overview: Overview | null) =>
  overview?.referral?.program?.enabled === false ? null : overview?.referral ?? null;

/** Leaves the account on this device. The page is loaded anew, so nothing of the customer stays in memory. */
export function useSignOut(): [() => Promise<void>, ReactNode] {
  const [ask, question] = useConfirm();
  return [async () => {
    if (!await ask({ title: "Выйти из аккаунта?", text: "Чтобы вернуться, войдите снова любым подключённым способом.", action: "Выйти", danger: true })) return;
    await releaseDevicePush(v1Push.remove);
    await fetch("/auth/v1/session", { method: "DELETE", credentials: "same-origin", cache: "no-store" }).catch(() => null);
    forgetOverview();
    window.location.assign("/login");
  }, question];
}

const links = [
  { to: "/cabinet", label: "Главная", icon: "home" },
  { to: "/tariffs", label: "Купить", icon: "shopping-cart" },
  { to: "/referral", label: "Пригласить", icon: "user-plus" },
  { to: "/profile", label: "Профиль", icon: "user" },
  { to: "/support", label: "Поддержка", icon: "headphones" },
];

function CustomerFrame({ brand, title, icon, back, children }: {
  brand: FrameBrand; title: string; icon: string; back?: string; children: ReactNode;
}) {
  const { overview } = useOverview();
  const pathname = usePathname();
  const [menu, setMenu] = useState(false);
  const [signOut, question] = useSignOut();
  const name = overview?.profile.name || overview?.profile.email || "";
  const program = programOf(overview);
  const terms = program?.program ? rewardTerms(program.program) : null;
  const unread = overview?.unread ?? 0;
  const home = pathname === "/cabinet";
  const shown = links.filter(item => item.to !== "/referral" || program || !overview);
  const here = (to: string) => pathname === to || pathname.startsWith(to + "/");
  const greeting = name ? `Добро пожаловать, ${name}!` : "Добро пожаловать!";
  return (
    <div className="cab-frame">
      <a className="cab-skip" href="#main-content">К основному содержимому</a>
      <aside className="cab-side">
        <Link className="cab-brand" href="/cabinet"><Logo brand={brand} /><span><strong>{brand.name}</strong><small>Личный кабинет</small></span></Link>
        <nav aria-label="Разделы">
          {shown.slice(0, -1).map(item => <Link key={item.to} href={item.to} prefetch={false} className="cab-side__link"
            aria-current={here(item.to) ? "page" : undefined}><Icon name={item.icon} />{item.label}</Link>)}
        </nav>
        {terms && !here("/referral") ? (
          <Link className="cab-invite" href="/referral" prefetch={false}><strong><span className="cab-dot is-solid"><Icon name="gift" /></span>Приглашайте друзей</strong><small>{terms}</small></Link>
        ) : null}
        <div className="cab-side__foot">
          <Link href="/support" prefetch={false} className="cab-side__link" aria-current={here("/support") ? "page" : undefined}><Icon name="headphones" />Поддержка</Link>
          <Link href="/install" prefetch={false} className="cab-side__link" aria-current={here("/install") ? "page" : undefined}><Icon name="mobile" />Приложение</Link>
        </div>
      </aside>
      <div className="cab-panel">
        <header className="cab-bar">
          {back ? <Link className="cab-round" href={back} prefetch={false} aria-label="Назад"><Icon name="chevron-left" /></Link>
            : home ? <><Link className="cab-bar__logo" href="/cabinet" aria-label={brand.name}><Logo brand={brand} /></Link><span className="cab-round is-mark"><Icon name="home" /></span></>
              : <span className="cab-round is-mark"><Icon name={icon} /></span>}
          <div className="cab-bar__title">{home ? <small className="cab-bar__brand">{brand.name}</small> : null}<h1>{home ? greeting : title}</h1></div>
          <Link className="cab-round cab-bell" href="/notifications" prefetch={false} aria-label={unread ? `Уведомления: новых ${unread}` : "Уведомления"}>
            <Icon name="bell" />{unread ? <span aria-hidden="true">{unread > 99 ? "99+" : unread}</span> : null}</Link>
          <div className="cab-user" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false); }}
            onKeyDown={event => { if (event.key === "Escape") setMenu(false); }}>
            <button type="button" aria-expanded={menu} onClick={() => setMenu(value => !value)}>
              <span className="cab-avatar">{name.slice(0, 1).toUpperCase() || <Icon name="user" />}</span><span>{name || "Аккаунт"}</span><Icon name="chevron-down" /></button>
            {menu ? (
              <div className="cab-user__menu">
                <Link href="/profile" prefetch={false}><Icon name="user" />Профиль</Link>
                <Link href="/profile/payments" prefetch={false}><Icon name="receipt" />Платежи</Link>
                <button type="button" onClick={() => { setMenu(false); void signOut(); }}><Icon name="sign-out" />Выйти</button>
              </div>
            ) : null}
          </div>
        </header>
        <main id="main-content" className="cab-main" tabIndex={-1}>
          {home ? <PushReminder api={v1Push} /> : null}
          {/* Support stays open to a customer who has not agreed. */}
          {here("/support") ? children : <ConsentGate onSignOut={() => void signOut()}>{children}</ConsentGate>}
        </main>
      </div>
      <nav className="cab-tabs" aria-label="Быстрая навигация">
        {shown.map(item => <Link key={item.to} href={item.to} prefetch={false} aria-label={item.label}
          aria-current={here(item.to) ? "page" : undefined}><Icon name={item.icon} /><span>{item.label}</span></Link>)}
      </nav>
      {question}
    </div>
  );
}

function Logo({ brand }: { brand: FrameBrand }) {
  // eslint-disable-next-line @next/next/no-img-element -- a small local file of the brand
  return <img src={brand.logoUrl} width={36} height={36} alt="" />;
}

/** The frame of every page: with a menu for a customer, a plain column for a guest. */
export function V1Frame({ brand, title, hint, icon = "circle", back, guest = false, version, children }: {
  brand: FrameBrand; title: string; hint?: string; icon?: string; back?: string; guest?: boolean; version: string; children: ReactNode;
}) {
  const pathname = usePathname();
  if (!guest) return <CustomerFrame brand={brand} title={title} icon={icon} back={back}>{children}</CustomerFrame>;
  return (
    <main id="main-content" className="cab-guest">
      <Logo brand={brand} />
      <h1>{title}</h1>
      {hint ? <p>{hint}</p> : null}
      <div className="cab-guest__body">{children}</div>
      <footer>{pathname === "/login" ? null : <Link href="/login" prefetch={false}>Войти</Link>}<Link href="/support" prefetch={false}>Поддержка</Link><span aria-label={`Версия приложения ${version}`}>{brand.name} {version}</span></footer>
    </main>
  );
}
