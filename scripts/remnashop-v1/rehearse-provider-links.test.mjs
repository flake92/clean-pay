import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { rehearseProviderLinks } from './rehearse-provider-links.mjs';

test('rehearses source UUID through evidence and target ID on restored staging schemas', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const uuid = '753dce32-538f-4a0c-a418-6af2ea50e067';
  await db.exec(`
    CREATE SCHEMA legacy;
    CREATE TABLE legacy.alembic_version(version_num text);
    INSERT INTO legacy.alembic_version VALUES ('0064');
    CREATE TABLE public.alembic_version(version_num text);
    INSERT INTO public.alembic_version VALUES ('1058');
    CREATE TABLE legacy.transactions(id int PRIMARY KEY,user_id int,payment_id uuid,
      gateway_type text,currency text,status text,fulfillment_status text,purchase_type text,
      cancellation_reason text,fulfillment_completed_at timestamptz,is_test bool,pricing jsonb);
    CREATE TABLE public.transactions(id int PRIMARY KEY,idempotency_key text UNIQUE,
      gateway_type text,external_payment_id text);
    INSERT INTO legacy.transactions VALUES (7,2,'${uuid}','TELEGRAM_STARS','XTR',
      'COMPLETED','SUCCEEDED','RENEW',NULL,'2026-12-11T08:45:04.123456Z',true,
      '{"original_amount":"30.00","final_amount":20}');
    INSERT INTO public.transactions VALUES (7,'${uuid}','TELEGRAM_STARS','fixture-charge-7');
  `);
  const evidence = [{ legacyPaymentUuid: uuid, gateway: 'TELEGRAM_STARS', test: true,
    currency: 'XTR', grossAmount: '20.00', status: 'PAID', providerPaymentId: 'fixture-charge-7' }];
  const good = await rehearseProviderLinks(db, evidence);
  assert.equal(good.result, 'provider-target-parity-only');
  assert.equal(good.expected, 1);
  assert.doesNotMatch(JSON.stringify(good), /753dce32|fixture-charge/);
  const sourceBlocked = await rehearseProviderLinks(db, [{ ...evidence[0], test: false }]);
  assert.equal(sourceBlocked.stage, 'source');
  assert.equal(sourceBlocked.report.blockers['provider-evidence-mismatch'], 1);
  await db.exec("UPDATE public.transactions SET external_payment_id='wrong'");
  const targetBlocked = await rehearseProviderLinks(db, evidence);
  assert.equal(targetBlocked.result, 'blocked');
  assert.equal(targetBlocked.counts.externalIdMismatch, 1);
  await db.exec("UPDATE legacy.alembic_version SET version_num = '0046'");
  assert.deepEqual((await rehearseProviderLinks(db, evidence)).blockers, { 'expected-legacy-0064-with-timezone': 1 });
});

test('CLI refuses to connect without explicit staging scope', () => {
  const file = fileURLToPath(new URL('./rehearse-provider-links.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [file], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--stopped-staging-copy/);
  assert.equal(run.stdout, '');
});
