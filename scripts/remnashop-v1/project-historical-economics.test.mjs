import assert from 'node:assert/strict';
import test from 'node:test';
import { projectHistoricalEconomics } from './project-historical-economics.mjs';

const key='a209016d-0c30-46b2-a0db-f75cc2df2dcd', at='2026-07-12T10:11:12.123456Z';
const base={ paymentId:key, paidAt:at, currency:'RUB', anchorCurrency:'RUB', discountPercent:25,
  basePrice:'101.00', finalPrice:'75.00' };
const personal={ paymentId:key, percent:25, source:'PERSONAL', fromPromocode:false, promocodeId:null };
const fx={ paymentId:key, observedAt:at, sourceCurrency:'USD', targetCurrency:'RUB', convention:'anchor-per-source',
  numerator:'1',denominator:'2' };

test('validates legacy whole-unit truncation without rewriting source money', () => {
  const x=projectHistoricalEconomics(base,{discountEvidence:personal});
  assert.equal(x.result,'historical-economics-only');
  assert.deepEqual(x.values,{base_price:'101.00',final_price:'75.00',discount_percent:25,discount_source:'PERSONAL',
    discount_from_promocode:false,discount_promocode_id:null,anchor_base_price:'101.00',anchor_final_price:'75.00',anchor_unrated:false});
  assert.equal(projectHistoricalEconomics({...base,finalPrice:'75.75'},{discountEvidence:personal}).blockers[0],
    'historical-amount-disagrees-with-source-rules');
});

test('rejects guessing personal or purchase discount from the percentage', () => {
  assert.equal(projectHistoricalEconomics(base).blockers[0],'discount-source-evidence-required');
  const promo={...personal,source:'PURCHASE',fromPromocode:true,promocodeId:null};
  assert.equal(projectHistoricalEconomics(base,{discountEvidence:promo}).blockers[0],'discount-promocode-evidence-invalid');
  promo.promocodeId=99;
  assert.equal(projectHistoricalEconomics(base,{discountEvidence:promo}).values.discount_promocode_id,99);
});

test('uses explicit payment-bound rational FX with half-even cents', () => {
  const row={...base,currency:'USD',anchorCurrency:'RUB',discountPercent:0,basePrice:'1.01',finalPrice:'1.01'};
  assert.equal(projectHistoricalEconomics(row).blockers[0],'historical-fx-evidence-required');
  const economics=projectHistoricalEconomics(row,{fxEvidence:fx});
  assert.equal(economics.values.final_price,'1.01');
  assert.equal(economics.values.anchor_final_price,'0.50');
  assert.equal(projectHistoricalEconomics({...row,basePrice:'1.03',finalPrice:'1.03'},{fxEvidence:fx}).values.anchor_final_price,'0.52');
  assert.equal(projectHistoricalEconomics(row,{fxEvidence:{...fx,observedAt:'2026-07-12T10:11:12.123457Z'}}).blockers[0],
    'historical-fx-evidence-required');
  assert.equal(projectHistoricalEconomics(row,{fxEvidence:{...fx,numerator:'999999999999999999'}}).blockers[0],
    'anchor-amount-not-exactly-representable');
});

test('separates whole-unit rounding without discount and USD half-even discount', () => {
  const rounded=projectHistoricalEconomics({...base,basePrice:'1.50',finalPrice:'1.00',discountPercent:0});
  assert.equal(rounded.values.discount_source,'NONE');
  const row={...base,currency:'USD',anchorCurrency:'USD',basePrice:'100.10',finalPrice:'50.05',discountPercent:50};
  assert.equal(projectHistoricalEconomics(row,{discountEvidence:{...personal,percent:50}}).values.final_price,'50.05');
  assert.equal(projectHistoricalEconomics({...base,discountPercent:100,finalPrice:'0.00'}).blockers[0],
    'free-order-needs-separate-disposition');
});
