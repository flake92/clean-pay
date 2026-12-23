"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import { callV1, dateText, days, reason } from "./v1-api";
import { refreshOverview, useOverview, type Overview } from "./v1-store";
import { rewardTerms, rewardText, timeLeft } from "./v1-subscription";
import { Btn, Card, CopyField, Dialog, FormMessage, Icon, Loading, Qr, Row, Tile, useConfirm } from "./v1-ui";

type Friend = { name: string | null; level: number; created_at: string; reward_amounts: Record<string, string> };
const root = "/auth/v1/session/invitations";

function HowItWorks({ referral, onClose }: { referral: NonNullable<Overview["referral"]>; onClose(): void }) {
  const program = referral.program;
  const levels = program ? Object.keys(program.reward_amounts).map(Number).sort((a, b) => a - b)
    .flatMap(level => { const terms = rewardTerms(program, level); return terms ? [{ level, terms }] : []; }) : [];
  return (
    <Dialog title="Как это работает?" icon="question-circle" onClose={onClose}>
      <ol className="cab-how">
        <li><strong>Поделитесь ссылкой</strong><span>Отправьте её другу или покажите QR-код.</span></li>
        <li><strong>Друг регистрируется по ссылке</strong><span>{program && program.invitee_reward_amount > 0
          ? `${program.invitee_reward_trigger === "FIRST_PURCHASE" ? "После первой оплаты он получит" : "И сразу получает"} ${rewardText(program.invitee_reward_type, program.invitee_reward_amount)}.` : "И закрепляется за вами."}</span></li>
        <li><strong>Друг оплачивает подписку</strong><span>{levels[0] ? `Вы получаете: ${levels[0].terms}. ` : ""}{program?.accrual_strategy === "FIRST_PAYMENT"
          ? "Только за его первую оплату." : "За каждую оплату: покупку, продление и смену тарифа."}</span></li>
        <li><strong>{program?.reward_type === "POINTS" ? "Обменяйте баллы" : "Примените бонусные дни"}</strong><span>{program?.reward_type === "POINTS"
          ? "Напишите в поддержку, и мы проведём обмен." : "Добавьте их к любой своей подписке."}</span></li>
      </ol>
      {levels.length > 1 ? <><p>Друзья ваших друзей тоже приносят награду:</p><ul className="cab-how">{levels.slice(1).map(row => <li key={row.level}>{row.level} уровень: {row.terms}</li>)}</ul></> : null}
      <p><small>Пригласить можно того, кто ещё не пользуется сервисом. Пробные подписки наград не приносят, а при возврате платежа награда за него отменяется.</small></p>
    </Dialog>
  );
}

type Invite = { token: string; expires_at: string };
/** RemnaShop 1.3 may give every friend a link of their own, good for one registration. */
function OneTimeLinks({ inviteBase, bot, limit }: { inviteBase: string; bot: string | null; limit: number }) {
  const [links, setLinks] = useState<Invite[] | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const { data } = await callV1<{ items: Invite[] }>(root + "/links");
    if (data) { setLinks(data.items); setError(""); } else setError("Не удалось загрузить ссылки.");
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(); }, [load]);
  async function create() {
    setBusy(true); setError("");
    const result = await callV1<{ code?: string }>(root + "/links/create");
    // A lost answer may have made a link already, so the list is read again in any case.
    await load();
    if (result.status !== 204) setError(reason(result.data?.code));
    setBusy(false);
  }
  const full = links !== null && links.length >= limit;
  return (
    <>
      <p>Каждая ссылка подходит одному другу. Для следующего создайте новую.</p>
      {links?.map(({ token, expires_at }) => {
        const until = `до ${new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date(expires_at))}`;
        const link = `${inviteBase}/invite/${token}`;
        return (
          <div key={token} className="cab-stack">
            <CopyField label="Ссылка для браузера" value={link} hint={`Для браузера, ${until}`} />
            {bot ? <CopyField label="Ссылка для Telegram" value={`https://t.me/${bot}?start=ref_${token}`} hint={`Для Telegram, ${until}`} /> : null}
            <Btn className="is-small" icon="qrcode" onClick={() => setQr(link)}>QR-код</Btn>
          </div>
        );
      })}
      <FormMessage text={error} />
      {links ? <Btn tone="primary" icon="plus" busy={busy} disabled={full} onClick={create}>Создать ссылку</Btn>
        : error ? <Btn icon="refresh" onClick={() => void load()}>Повторить</Btn> : <p role="status">Загружаем ссылки…</p>}
      {full ? <p><small>Одновременно действует не больше {limit}. Новую можно создать, когда одной из них воспользуются или её срок закончится.</small></p> : null}
      {qr ? <Dialog title="Покажите код другу" icon="qrcode" onClose={() => setQr(null)}><Qr text={qr} label="QR-код вашего приглашения" /></Dialog> : null}
    </>
  );
}

function RedeemDays({ overview, onClose }: { overview: Overview; onClose(): void }) {
  const have = overview.referral?.bonus_days ?? 0;
  const [targets, setTargets] = useState<number[] | null>(null);
  const [target, setTarget] = useState<number | null>(null);
  const [count, setCount] = useState(String(have));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (have < 1) return;
    void callV1<{ subscription_ids: number[] }>(root + "/targets").then(({ data }) => {
      if (!data) return setError("Не удалось узнать, к каким подпискам можно добавить дни.");
      setTargets(data.subscription_ids);
      setTarget(data.subscription_ids[0] ?? null);
    });
  }, [have]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!target || busy) return;
    setBusy(true); setError("");
    const result = await callV1<{ code?: string }>(root + "/redeem", { subscription_id: target, days: Number(count) });
    setBusy(false);
    // A lost answer may have spent the days already: show the balance there is now.
    void refreshOverview(true);
    if (result.status === 204) setDone(true);
    else setError(result.status === 0 || result.status >= 500 ? "Не удалось получить ответ. Проверьте срок подписки, прежде чем повторять." : reason(result.data?.code));
  }
  if (done) return <Dialog title="Бонусные дни применены" icon="check" onClose={onClose} actions={<Btn tone="accent" onClick={onClose}>Готово</Btn>}><p>Подписка продлена на {days(Number(count))}.</p></Dialog>;
  const options = overview.subscriptions.filter(item => targets?.includes(item.id));
  return (
    <Dialog title="Применить бонусные дни" icon="calendar-plus" onClose={onClose}>
      {have < 1 ? <p>Бонусных дней пока нет. Они начисляются за приглашённых друзей, и подписка продлится на столько же дней.</p>
        : targets && options.length === 0 ? <p>Нет подписки, к которой можно добавить дни.</p>
          : !targets ? error ? null : <p role="status">Проверяем подписки…</p> : (
            <form className="cab-stack" onSubmit={submit}>
              <label className="cab-field">Подписка<select value={target ?? ""} onChange={event => setTarget(Number(event.currentTarget.value))}>
                {options.map(item => <option key={item.id} value={item.id}>{item.plan_name}, осталось {timeLeft(item)}</option>)}</select></label>
              <label className="cab-field">Сколько дней (доступно {have})
                <input type="number" required min={1} max={have} step={1} inputMode="numeric" value={count} onChange={event => setCount(event.currentTarget.value)} /></label>
              <Btn type="submit" tone="accent" busy={busy}>Применить</Btn>
            </form>
          )}
      <FormMessage text={error} />
    </Dialog>
  );
}

function Friends() {
  const [friends, setFriends] = useState<Friend[] | null>(null);
  const [total, setTotal] = useState(0);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async (page: number) => {
    const { data } = await callV1<{ items: Friend[]; total: number }>(root + "/friends", { page });
    setFailed(!data);
    if (!data) return;
    setTotal(data.total);
    setFriends(value => page === 1 ? data.items : [...value ?? [], ...data.items]);
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request
  useEffect(() => { void load(1); }, [load]);
  if (!friends) return failed ? <FormMessage text="Не удалось загрузить список друзей." /> : null;
  return (
    <Card title="Приглашённые друзья" className="cab-list">
      {friends.length === 0 ? <p>Пока никого. Поделитесь ссылкой.</p> : null}
      <ul>{friends.map((friend, index) => {
        const rewards = Object.entries(friend.reward_amounts).filter(([, amount]) => Number(amount) > 0)
          .map(([type, amount]) => "+" + rewardText(type === "POINTS" ? "POINTS" : "EXTRA_DAYS", Number(amount))).join(", ");
        return <Row key={index} icon={<Icon name="user" />} title={friend.name || `Друг ${index + 1}`}
          hint={`${friend.level > 1 ? `${friend.level} уровень · ` : ""}${dateText(friend.created_at)}`} action={rewards ? <b className="cab-plus">{rewards}</b> : null} />;
      })}</ul>
      {friends.length < total ? <Btn onClick={() => void load(Math.floor(friends.length / 20) + 1)}>Показать ещё</Btn> : null}
    </Card>
  );
}

export function V1Referral({ inviteBase }: { inviteBase: string }) {
  const { overview, failed } = useOverview();
  const [open, setOpen] = useState<"qr" | "how" | "days" | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "success" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, question] = useConfirm();
  if (!overview && !failed) return <Loading label="Загружаем приглашения…" blocks={3} />;
  const referral = overview?.referral;
  // With one-time links, or with the program off, RemnaShop 1.3 sends no permanent code.
  const oneTime = referral?.program?.link_mode === "ONE_TIME";
  if (!overview || !referral || (!referral.referral_code && !oneTime && referral.program?.enabled !== false)) {
    return <Card title="Приглашения временно недоступны"><p>Попробуйте открыть страницу чуть позже.</p><Btn icon="refresh" onClick={() => refreshOverview(true)}>Повторить</Btn></Card>;
  }
  const { program, counts_by_level: levels = {} } = referral;
  if (program?.enabled === false) {
    return <Card title="Программа приглашений выключена"><p>Сейчас новые приглашения не приносят наград.{referral.bonus_days > 0 ? " Накопленные дни можно применить." : ""}</p>
      {referral.bonus_days > 0 ? <Btn tone="accent" onClick={() => setOpen("days")}>Применить дни</Btn> : null}
      {open === "days" ? <RedeemDays overview={overview} onClose={() => setOpen(null)} /> : null}</Card>;
  }
  const code = encodeURIComponent(referral.referral_code ?? "");
  const link = `${inviteBase}/invite/${code}`;
  const bot = overview.shop?.bot_username ? `https://t.me/${overview.shop.bot_username}?start=ref_${code}` : null;
  const terms = program ? rewardTerms(program) : null;
  const counts = Object.entries(levels).map(([level, count]) => ({ level: Number(level), count })).sort((a, b) => a.level - b.level)
    .filter(row => row.level === 1 || row.count > 0 || row.level <= (program?.max_level ?? 1));
  const share = async () => {
    try { await navigator.share({ title: "Приглашение", url: link }); } catch { /* the customer closed the window */ }
  };
  async function reset() {
    if (!await ask({ title: "Создать новую ссылку?", text: "Старая ссылка-приглашение перестанет работать.", action: "Создать", danger: true })) return;
    setBusy(true); setMessage(null);
    const result = await callV1<{ code?: string }>(root + "/reset");
    if (result.status === 204) { await refreshOverview(true); setMessage({ text: "Новая ссылка готова.", tone: "success" }); }
    else setMessage({ text: reason(result.data?.code), tone: "error" });
    setBusy(false);
  }
  return (
    <div className="cab-stack">
      <Card title="Приглашайте друзей" icon="gift">
        {terms ? <p>Получайте {terms}</p> : null}
        {oneTime ? <OneTimeLinks inviteBase={inviteBase} bot={overview.shop?.bot_username ?? null} limit={program?.invite_max_active ?? 1} /> : <>
        <CopyField label="Ссылка для браузера" value={link} hint="Для браузера" />
        {bot ? <CopyField label="Ссылка для Telegram" value={bot} hint="Для Telegram" /> : null}
        <div className="cab-actions is-wide">
          {typeof navigator !== "undefined" && "share" in navigator ? <Btn tone="primary" icon="share-alt" onClick={share}>Поделиться</Btn> : null}
          <Btn tone="accent" icon="qrcode" onClick={() => setOpen("qr")}>Открыть QR-код</Btn>
          {overview.shop?.referral_reset_enabled === false ? null : <Btn icon="refresh" busy={busy} onClick={reset}>Новая ссылка</Btn>}
        </div></>}
        <FormMessage text={message?.text ?? ""} tone={message?.tone} />
      </Card>
      <Card title={`Всего приглашённых: ${counts.reduce((sum, row) => sum + row.count, 0)}`}>
        <ol className="cab-chain"><li><span className="is-me"><Icon name="user" /></span><small>Вы</small></li>
          {counts.map(row => <li key={row.level}><span><Icon name="users" />{row.count}</span><small>{row.level} уровень</small></li>)}</ol>
      </Card>
      <div className="cab-tiles">
        <Tile value={Number(referral.points).toLocaleString("ru-RU")} label="Баллов" />
        <Tile value={referral.bonus_days} label="Бонусных дней" />
        <Tile icon="calendar-plus" label="Применить дни" onClick={() => setOpen("days")} />
        <Tile icon="question-circle" label="Как это работает?" onClick={() => setOpen("how")} />
      </div>
      <Friends />
      {open === "qr" ? <Dialog title="Покажите код другу" icon="qrcode" onClose={() => setOpen(null)}><Qr text={link} label="QR-код вашего приглашения" /></Dialog> : null}
      {open === "how" ? <HowItWorks referral={referral} onClose={() => setOpen(null)} /> : null}
      {open === "days" ? <RedeemDays overview={overview} onClose={() => setOpen(null)} /> : null}
      {question}
    </div>
  );
}
