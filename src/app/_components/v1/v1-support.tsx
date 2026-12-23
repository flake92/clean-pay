"use client";

import type { SupportViewModel } from "@/application/models/support";
import { SupportChatOpenButton } from "@/frontend/components/chatwoot-open-button";
import { buttonClass, Card, Icon, Row } from "./v1-ui";

const advice = [
  ["Проверьте подписку", "На главной странице видно, сколько осталось дней и трафика."],
  ["Обновите подписку в приложении", "Или добавьте её заново: «Подключить к устройству» на главной."],
  ["Проверьте число устройств", "Если свободных мест нет, отключите то, чем не пользуетесь."],
  ["Перевыпустите ссылку", "Если она попала к другим. Свои устройства придётся подключить заново."],
];

/** Contacts of the shop's support and what a customer can try alone. */
export function V1Support({ support }: { support: SupportViewModel }) {
  const contacts = support.enabled ? [
    support.email ? { icon: "envelope", title: "Почта", hint: support.email, href: `mailto:${support.email}`, action: "Написать" } : null,
    support.telegramUsername ? { icon: "telegram", title: "Telegram", hint: `@${support.telegramUsername.replace(/^@/u, "")}`,
      href: `https://t.me/${support.telegramUsername.replace(/^@/u, "")}`, action: "Открыть" } : null,
    support.faqUrl ? { icon: "book", title: "Ответы и инструкции", hint: "Частые вопросы", href: support.faqUrl, action: "Открыть" } : null,
  ].filter(item => item !== null) : [];
  return (
    <div className="cab-stack">
      <Card title="Напишите нам" icon="headphones">
        {support.liveChatEnabled ? <SupportChatOpenButton hideWhenSignedOut={contacts.length > 0} /> : null}
        {contacts.length ? (
          <ul className="cab-rows">
            {contacts.map(item => <Row key={item.title} icon={<Icon name={item.icon} />} title={item.title} hint={item.hint}
              action={<a className={buttonClass("glass", "is-small")} href={item.href} aria-label={`${item.action}: ${item.title}`}
                {...(item.href.startsWith("mailto:") ? {} : { target: "_blank", rel: "noreferrer" })}>{item.action}</a>} />)}
          </ul>
        ) : support.liveChatEnabled ? null : <p>Контакты поддержки пока не опубликованы.</p>}
      </Card>
      <Card title="Если VPN не работает" icon="wrench">
        <ol className="cab-how">{advice.map(([title, text]) => <li key={title}><strong>{title}</strong><span>{text}</span></li>)}</ol>
      </Card>
    </div>
  );
}
