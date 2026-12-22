// Use the very same host route and database credentials as the checkout probe.
import pg from "pg";
const { Client } = pg;

async function main() {
  const client = new Client({ connectionTimeoutMillis: 1000, query_timeout: 1000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
    console.log("Published loopback PostgreSQL port accepts SQL");
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error("PostgreSQL host probe not ready:", error.code || error.name);
  process.exitCode = 1;
});
