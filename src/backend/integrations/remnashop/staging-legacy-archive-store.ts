import { Client } from "pg";

import type { ArchiveSnapshot, ArchiveStamp } from "@/application/payments/ports/legacy-payment-history";
import { archiveSnapshot } from "./legacy-archive-codec";

const databaseName = "cleanpay_archive_cabinet_staging";
const readerRole = "cleanpay_archive_fixture_reader";
const target = "cleanpay-archive-staging";

function fixtureConnection(raw: string) {
  try {
    const url = new URL(raw);
    return ["postgresql:", "postgres:"].includes(url.protocol) && url.hostname === "127.0.0.1"
      && url.port && url.username === readerRole && url.password && url.pathname === "/" + databaseName
      && !url.search && !url.hash ? url.href : null;
  } catch {
    return null;
  }
}

async function scopedRead<T>(connectionString: string, operation: (client: Client) => Promise<T>): Promise<T | null> {
  const client = new Client({
    connectionString, connectionTimeoutMillis: 2000, statement_timeout: 2500,
    query_timeout: 3200, application_name: "cleanpay-archive-fixture-reader",
  });
  try {
    await client.connect();
    const scope = await client.query("SELECT current_database() AS database, current_user AS role");
    if (scope.rows.length !== 1 || scope.rows[0].database !== databaseName || scope.rows[0].role !== readerRole) return null;
    await client.query("BEGIN READ ONLY");
    return await operation(client);
  } catch {
    return null;
  } finally {
    try { await client.end(); } catch { /* No credentials or results in logs. */ }
  }
}

export function stagingLegacyArchiveStore() {
  if (process.env.NODE_ENV === "production" || process.env.CLEAN_PAY_V1_ARCHIVE_STAGING !== "true") return null;
  const connectionString = fixtureConnection(process.env.CLEAN_PAY_V1_ARCHIVE_STAGING_DB_URL ?? "");
  if (!connectionString) return null;
  return {
    async readBoundRows(nativeAccountId: number, limit: number): Promise<ArchiveSnapshot | null> {
      return scopedRead(connectionString, async (client) => {
        const response = await client.query("SELECT cp_archive_api.read_projection($1::bigint,$2::integer) AS snapshot",
          [nativeAccountId, limit]);
        const parsed = archiveSnapshot.safeParse(response.rows[0]?.snapshot);
        if (response.rows.length !== 1 || !parsed.success || parsed.data.nativeAccountId !== nativeAccountId
          || parsed.data.stamp.target !== target) return null;
        return parsed.data;
      });
    },
    async isCurrent(nativeAccountId: number, stamp: ArchiveStamp) {
      if (stamp.target !== target) return false;
      return (await scopedRead(connectionString, async (client) => {
        const response = await client.query(
          "SELECT cp_archive_api.projection_current($1::bigint,$2::bigint,$3::text,$4::text,$5::text) AS current",
          [nativeAccountId, stamp.generation, stamp.target, stamp.archiveSha256, stamp.importSha256],
        );
        return response.rows.length === 1 && response.rows[0].current === true;
      })) === true;
    },
  };
}
