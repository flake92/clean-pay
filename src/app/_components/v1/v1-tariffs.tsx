"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { V1Purchase, type Purchase } from "./v1-purchase";
import { refreshOverview, useOverview } from "./v1-store";
import { discountOf, isUsable, timeLeft } from "./v1-subscription";
import { Btn, Card, Loading, Row, Icon } from "./v1-ui";

export function V1Tariffs({ planCode = null, renewId = null, changeId = null }: {
  planCode?: string | null; renewId?: number | null; changeId?: number | null;
}) {
  const { overview, failed } = useOverview();
  const router = useRouter();
  const [another, setAnother] = useState(false);
  const owned = overview?.subscriptions;
  const target = owned?.find(item => item.id === (renewId ?? changeId)) ?? null;
  const targetId = target?.id, targetPlan = target?.plan_id;
  // The same object between refreshes of the overview: a new one would start the choice over.
  const purchase = useMemo<Purchase>(() => targetId && renewId ? { type: "RENEW", subscriptionId: targetId }
    : targetId && targetPlan ? { type: "CHANGE", subscriptionId: targetId, planId: targetPlan }
      : planCode ? { type: "NEW", planCode } : { type: "NEW" }, [targetId, targetPlan, renewId, planCode]);

  if (!overview) {
    return failed ? <Card title="Тарифы временно недоступны"><p>Не удалось получить данные. Попробуйте чуть позже.</p>
      <Btn tone="accent" icon="refresh" onClick={() => refreshOverview(true)}>Повторить</Btn></Card> : <Loading label="Загружаем тарифы…" blocks={3} />;
  }
  if (overview.shop?.payments_enabled === false) {
    return <Card title="Оплата временно отключена"><p>Действующие подписки продолжают работать. Загляните позже.</p></Card>;
  }
  // Buying a second one by mistake is the usual reason for a refund, so it is asked first.
  const paid = purchase.type === "NEW" && !planCode && !another ? overview.subscriptions.filter(item => !item.is_trial && isUsable(item)) : [];
  if (paid.length > 0) {
    return (
      <Card title="У вас уже есть подписка" className="cab-list">
        <p>Продлите её или смените тариф. Ещё одна подписка нужна, только если вы хотите отдельную ссылку и отдельный лимит устройств.</p>
        <ul>{paid.map(item => <Row key={item.id} icon={<Icon name="bolt" />} title={item.plan_name} hint={`Осталось: ${timeLeft(item)}`}
          action={<div className="cab-actions">{item.is_unlimited ? null : <Btn tone="accent" className="is-small" onClick={() => router.push(`/tariffs?renew=${item.id}`)}>Продлить</Btn>}
            <Btn className="is-small" onClick={() => router.push(`/tariffs?change=${item.id}`)}>Сменить</Btn></div>} />)}</ul>
        <Btn icon="plus" onClick={() => setAnother(true)}>Купить ещё одну</Btn>
      </Card>
    );
  }
  return <V1Purchase key={purchase.type + (targetId ?? "")} purchase={purchase} email={overview.profile.email} discount={discountOf(overview.profile)}
    onClose={() => { void refreshOverview(true); router.push("/cabinet"); }} />;
}
