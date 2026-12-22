import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";

test("staging gift metadata preserves unlimited without loosening owner or granting write access", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const schema = await readFile(new URL("./staging-gift-owner-metadata.sql", import.meta.url), "utf8");
  await db.exec(schema);
  await db.exec("CREATE ROLE gift_metadata_test_reader; GRANT USAGE ON SCHEMA cleanpay_gift_sidecar TO gift_metadata_test_reader; GRANT SELECT ON cleanpay_gift_sidecar.owner_metadata TO gift_metadata_test_reader");
  const insert = "INSERT INTO cleanpay_gift_sidecar.owner_metadata VALUES ($1,$2,$3,$4,$5,$6,$7)";
  const origin = "https://gift.fixture.invalid";
  const one = [origin, 3, "opaque_gift_fixture_0001", "AVAILABLE", 0, "Unlimited", null];
  await db.query(insert, one);
  await assert.rejects(db.query(insert, [origin, 4, "opaque_gift_fixture_0002", "AVAILABLE", -1, "Negative", null]), /check constraint/i);
  await db.query(insert, [origin, 4, "opaque_gift_fixture_0003", "HISTORICAL_HOLD", 30, "Standard", null]);
  await db.query(insert, ["https://other.fixture.invalid", 3, "opaque_gift_fixture_0004", "AVAILABLE", 90, "Other", null]);
  await db.exec("SET ROLE gift_metadata_test_reader");
  const { rows } = await db.query(
    "SELECT duration_days,expires_at FROM cleanpay_gift_sidecar.owner_metadata WHERE provider_origin=$1 AND owner_id=$2 ORDER BY public_ref",
    [origin, 3],
  );
  assert.deepEqual(rows,[{ duration_days: 0, expires_at: null }]);
  await assert.rejects(db.exec("DELETE FROM cleanpay_gift_sidecar.owner_metadata"), /permission denied/i);
});
