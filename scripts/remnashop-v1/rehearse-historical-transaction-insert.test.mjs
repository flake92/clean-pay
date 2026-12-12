import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { planHistoricalTransactionRows } from './plan-historical-transaction-rows.mjs';
import { rehearseHistoricalTransactionInsert } from './rehearse-historical-transaction-insert.mjs';

const key='40f2ad3f-acd4-4420-a287-ec45b98d34a2';
const paid='2026-07-12T10:11:12.123455Z', fulfilled='2026-07-12T10:11:12.123456Z', updated='2026-07-12T10:11:12.123457Z';
function input() {
  return {
    anchorCurrency: 'RUB',
    source: [{ id: 8801, user_id: 81023, payment_id: key, gateway_type: 'YOOKASSA', currency: 'RUB',
      status: 'COMPLETED', fulfillment_status: 'SUCCEEDED', fulfillment_completed_at: fulfilled,
      purchase_type: 'RENEW', cancellation_reason: null, is_test: false, base_price_text: '975.010',
      final_price_text: '975.01', pricing_discount_percent: 0, created_at: '2026-07-12T09:00:00Z', updated_at: updated,
      plan_snapshot: { id: 9301, name: 'Fixture plan', duration: 30, traffic_limit: 0, device_limit: 2,
        traffic_limit_strategy: 'NO_RESET', is_trial: false, internal_squads: [], external_squad: null, tag: null },
    }],
    evidence: [{ legacyPaymentUuid: key, gateway: 'YOOKASSA', currency: 'RUB', test: false, grossAmount: '975.01',
      status: 'PAID', providerPaymentId: key, gatewayAccount: null, paidAt: paid }],
    checkoutFacts: [{ id: 8801, payment_id: key, channel: 'CABINET', expiresAt: '2026-07-12T11:00:00Z',
      fulfilledAt: fulfilled, fulfilledSubscriptionId: 7601, targetSubscriptionId: 7601 }],
    targetPlans: [{ id: 9301, name: 'Fixture plan', public_code: 'fixture-plan' }],
    targetUsers: [{ id: 81023 }], targetSubscriptions: [{ id: 7601, user_id: 81023 }],
  };
}

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE public.alembic_version(version_num text);
    INSERT INTO public.alembic_version VALUES ('1058');
    CREATE TABLE public.users(id int PRIMARY KEY, points numeric);
    CREATE TABLE public.plans(id int PRIMARY KEY,name text,public_code text);
    CREATE TABLE public.promocodes(id int PRIMARY KEY, reward_type text, reward int);
    CREATE TABLE public.promocode_activations(promocode_id int REFERENCES public.promocodes(id), user_id int, activated_at timestamptz);
    CREATE TABLE public.subscriptions(id int PRIMARY KEY,user_id int REFERENCES public.users(id),term int);
    CREATE TYPE public.paystatus AS ENUM ('PAID','REFUNDED');
    CREATE TYPE public.discountsource AS ENUM ('NONE','PERSONAL','PURCHASE','LOYALTY');
    CREATE TABLE public.transactions(id serial PRIMARY KEY, user_id int REFERENCES public.users(id),
      plan_id int REFERENCES public.plans(id), plan_snapshot jsonb NOT NULL, duration_days int NOT NULL,
      currency text NOT NULL,purchase_type text NOT NULL,channel text NOT NULL,
      target_subscription_id int REFERENCES public.subscriptions(id), fulfilled_subscription_id int REFERENCES public.subscriptions(id),
      gateway_type text,gateway_account text,external_payment_id text,status public.paystatus NOT NULL,
      base_price numeric(10,2) NOT NULL,final_price numeric(10,2) NOT NULL,
      anchor_base_price numeric(10,2) NOT NULL,anchor_final_price numeric(10,2) NOT NULL,
      anchor_unrated boolean,discount_percent int,discount_source public.discountsource,discount_from_promocode boolean,
      discount_promocode_id int REFERENCES public.promocodes(id),idempotency_key varchar(36) UNIQUE,created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,paid_at timestamptz,fulfilled_at timestamptz,
      is_test boolean,is_recurring boolean,CHECK (status <> 'PAID' OR paid_at IS NOT NULL),
      UNIQUE (gateway_type, external_payment_id));
    INSERT INTO public.users VALUES (81023,17),(81024,4);
    INSERT INTO public.plans VALUES (9301,'Fixture plan','fixture-plan');
    INSERT INTO public.subscriptions VALUES (7601,81023,30);
  `);
  return db;
}

test('proves settlement and existing fulfillment separately at exact timestamps', () => {
  const result = planHistoricalTransactionRows(input());
  assert.equal(result.report.result, 'historical-transaction-projection-only');
  assert.equal(result.rows[0].paid_at, paid);
  assert.equal(result.rows[0].fulfilled_at, fulfilled);
  assert.equal(result.rows[0].final_price, '975.01');
  assert.doesNotMatch(JSON.stringify(result.report), /40f2ad3f|975\.01|81023/);
});

test('rejects source-derived YooKassa ID as sole proof or a guessed entitlement', () => {
  const value = input();
  value.evidence = [];
  assert.deepEqual(planHistoricalTransactionRows(value).report.blockers, { 'explicit-provider-and-account-evidence-required': 1 });
  value.evidence = input().evidence;
  value.checkoutFacts[0].fulfilledSubscriptionId = null;
  assert.deepEqual(planHistoricalTransactionRows(value).report.blockers, { 'fulfillment-link-independent-evidence-required': 1 });
});

test('allows verified full pre-fulfillment refund as history but holds a post-fulfillment refund', () => {
  const v=input();
  Object.assign(v.source[0],{ status:'REFUNDED',fulfillment_status:'NOT_STARTED',fulfillment_completed_at:null });
  Object.assign(v.evidence[0],{ status:'REFUNDED',refundedAmount:'975.01',refundReference:'fixture-refund',refundedAt:updated });
  Object.assign(v.checkoutFacts[0],{ fulfilledAt:null,fulfilledSubscriptionId:null,targetSubscriptionId:null });
  const result=planHistoricalTransactionRows(v);
  assert.equal(result.rows[0].status,'REFUNDED');
  assert.equal(result.rows[0].fulfilled_subscription_id,null);
  assert.equal(result.provenance[0].refund_reference,'fixture-refund');
  v.source[0].fulfillment_status='SUCCEEDED';
  v.source[0].fulfillment_completed_at=fulfilled;
  assert.equal(planHistoricalTransactionRows(v).report.blockers['refund-entitlement-reversal-needs-disposition'],1);
});

test('rejects unsupported CHANGE, or discount and currency conversion without evidence, or missing plan', () => {
  const v=input();
  v.source[0].pricing_discount_percent=10;
  assert.equal(planHistoricalTransactionRows(v).report.blockers['discount-source-evidence-required'],1);
  v.source[0].pricing_discount_percent=0;
  v.source[0].purchase_type='CHANGE';
  assert.equal(planHistoricalTransactionRows(v).report.blockers['payment-outside-supported-ledger-slice'],1);
  v.source[0].purchase_type='RENEW';
  v.anchorCurrency='USD';
  assert.equal(planHistoricalTransactionRows(v).report.blockers['historical-amount-disagrees-with-source-rules'],1);
  v.anchorCurrency='RUB';
  v.targetPlans[0].name='Different';
  assert.equal(planHistoricalTransactionRows(v).report.blockers['target-plan-snapshot-unverified'],1);
});

test('inserts exact ledger inside the fixture and rolls back without subscription or sequence writes', async t => {
  const db=await fixture(t);
  let inner;
  const report=await rehearseHistoricalTransactionInsert({ async query(sql, params) {
    const result=await db.query(sql,params);
    if(sql.trim().startsWith('INSERT INTO public.transactions')) inner=(await db.query(`SELECT final_price::text,
      to_char(paid_at,'US') AS paid,to_char(fulfilled_at,'US') AS fulfilled FROM public.transactions`)).rows[0];
    return result;
  } },input());
  assert.deepEqual(inner,{final_price:'975.01',paid:'123455',fulfilled:'123456'});
  assert.equal(report.result,'historical-payment-insert-rehearsed-and-rolled-back');
  assert.deepEqual((await db.query('SELECT id FROM public.transactions')).rows,[]);
  assert.equal((await db.query('SELECT term FROM public.subscriptions')).rows[0].term,30);
  assert.equal((await db.query('SELECT is_called FROM public.transactions_id_seq')).rows[0].is_called,false);
});

test('fails closed on actual wrong owner, lost scale or a late check failure', async t => {
  const db=await fixture(t);
  await db.exec('UPDATE public.subscriptions SET user_id=81024');
  assert.equal((await rehearseHistoricalTransactionInsert(db,input())).blockers['target-plan-or-entitlement-evidence-mismatch'],1);
  await db.exec('UPDATE public.subscriptions SET user_id=81023');
  let inserted=false;
  await assert.rejects(rehearseHistoricalTransactionInsert({async query(sql,params) {
    if(inserted && sql.trim().startsWith('WITH expected AS MATERIALIZED')) throw new Error('injected-late-failure');
    const result=await db.query(sql,params);
    if(sql.trim().startsWith('INSERT INTO public.transactions')) inserted=true;
    return result;
  }},input()),/injected-late-failure/);
  assert.equal(inserted,true);
  assert.deepEqual((await db.query('SELECT id FROM public.transactions')).rows,[]);
  await db.exec('ALTER TABLE public.transactions ALTER COLUMN final_price TYPE numeric(10,0)');
  assert.equal((await rehearseHistoricalTransactionInsert(db,input())).blockers['unexpected-transaction-column-shape'],1);
});

function inputWithPromocodeAndFx() {
  const v=input();
  Object.assign(v.source[0],{currency:'USD',base_price_text:'101.00',final_price_text:'75.75',pricing_discount_percent:25});
  Object.assign(v.evidence[0],{currency:'USD',grossAmount:'75.75'});
  Object.assign(v.checkoutFacts[0],{
    discountEvidence:{paymentId:key,percent:25,source:'PURCHASE',fromPromocode:true,promocodeId:834},
    fxEvidence:{paymentId:key,sourceCurrency:'USD',targetCurrency:'RUB',observedAt:paid,
      convention:'anchor-per-source',numerator:'2',denominator:'1'},
  });
  return v;
}

test('rehearses exact FX and a previously activated discount without redeeming it or changing the order', async t => {
  const db=await fixture(t);
  await db.exec(`
    INSERT INTO public.promocodes VALUES(834,'PURCHASE_DISCOUNT',25);
    INSERT INTO public.promocode_activations VALUES(834,81023,'2026-07-12T10:00:00Z');
  `);
  let inner;
  const report=await rehearseHistoricalTransactionInsert({async query(sql,params) {
    const result=await db.query(sql,params);
    if(sql.trim().startsWith('INSERT INTO public.transactions')) inner=(await db.query(`
      SELECT base_price::text,final_price::text,anchor_base_price::text,anchor_final_price::text,
        discount_source::text,discount_percent,discount_from_promocode,discount_promocode_id,anchor_unrated
      FROM public.transactions`)).rows[0];
    return result;
  }},inputWithPromocodeAndFx());
  assert.equal(report.result,'historical-payment-insert-rehearsed-and-rolled-back');
  assert.deepEqual(inner,{base_price:'101.00',final_price:'75.75',anchor_base_price:'202.00',anchor_final_price:'151.50',
    discount_source:'PURCHASE',discount_percent:25,discount_from_promocode:true,discount_promocode_id:834,anchor_unrated:false});
  assert.deepEqual((await db.query('SELECT id FROM public.transactions')).rows,[]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM public.promocode_activations')).rows[0].n,1);
  assert.equal((await db.query('SELECT reward FROM public.promocodes')).rows[0].reward,25);
  assert.equal((await db.query('SELECT term FROM public.subscriptions')).rows[0].term,30);
});

test('missing historical FX, wrong activation user/date or a changed promo rejects before insert', async t => {
  const db=await fixture(t);
  const v=inputWithPromocodeAndFx();
  let inserts=0, transactions=0;
  const watched={async query(sql, params) {
    if(sql.startsWith('BEGIN')) transactions++;
    if(sql.trim().startsWith('INSERT')) inserts++;
    return db.query(sql,params);
  }};
  const fx=v.checkoutFacts[0].fxEvidence;
  delete v.checkoutFacts[0].fxEvidence;
  assert.equal((await rehearseHistoricalTransactionInsert(watched,v)).blockers['historical-fx-evidence-required'],1);
  assert.equal(transactions,0);
  v.checkoutFacts[0].fxEvidence=fx;
  await db.exec(`
    INSERT INTO public.promocodes VALUES(834,'PURCHASE_DISCOUNT',25);
    INSERT INTO public.promocode_activations VALUES(834,81024,'2026-07-12T10:00:00Z'),
      (834,81023,'2026-07-12T10:11:12.123456Z');
  `);
  assert.equal((await rehearseHistoricalTransactionInsert(watched,v)).blockers['target-historical-promocode-evidence-mismatch'],1);
  await db.exec("UPDATE public.promocode_activations SET activated_at='2026-07-12T10:00:00Z'; UPDATE public.promocodes SET reward=30");
  assert.equal((await rehearseHistoricalTransactionInsert(watched,v)).blockers['target-historical-promocode-evidence-mismatch'],1);
  assert.equal(inserts,0);
});

test('holds purchase-discount restoration on a refund and does not invent an FX rate', () => {
  const v=inputWithPromocodeAndFx();
  Object.assign(v.source[0],{status:'REFUNDED',fulfillment_status:'NOT_STARTED',fulfillment_completed_at:null});
  Object.assign(v.evidence[0],{status:'REFUNDED',refundedAmount:'75.75',refundReference:'fixture-refund',refundedAt:updated});
  Object.assign(v.checkoutFacts[0],{fulfilledAt:null,fulfilledSubscriptionId:null,targetSubscriptionId:null});
  assert.equal(planHistoricalTransactionRows(v).report.blockers['refund-purchase-discount-disposition-required'],1);
});
