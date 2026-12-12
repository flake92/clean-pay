import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { compareIdentityPolicy } from './compare-identity-policy.mjs';
import { planMergeAliases } from './plan-merge-aliases.mjs';

const CAP = 25_000;
const validOwner = n => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
const stop = (stage, blockers) => ({ result: 'blocked', stage, blockers });
const one = (stage, reason) => stop(stage, { [reason]: 1 });

const required = {
  legacy: {
    alembic_version: ['version_num'], users: ['id','merged_into_user_id','role','is_blocked','email','telegram_id','is_email_verified'],
    user_oauth_providers: ['user_id','provider','provider_id'],
  },
  public: {
    alembic_version: ['version_num'], users: ['id','role','is_blocked','email','email_canonical','telegram_id','password_hash',
      'login','permission_grants','permission_revokes','ip_allowlist','is_review_account','deleted_at'],
    oauth_identities: ['user_id','provider','external_id'],
  },
};
// All identifier fragments are source-code constants. Hash external OAuth IDs
// inside PostgreSQL; even the comparison process does not receive raw IDs.
const oauthDigest = column => `CASE WHEN char_length(${column}) BETWEEN 1 AND 255
  THEN encode(sha256(convert_to(${column}, 'UTF8')), 'hex') ELSE NULL END`;
const querySpec = {
  sourceUsers: `SELECT id, merged_into_user_id, role::text, is_blocked, email,
    telegram_id::text, is_email_verified FROM legacy.users`,
  targetUsers: `SELECT id, role::text, is_blocked, email, email_canonical, telegram_id::text,
    password_hash IS NOT NULL AS has_password, login IS NOT NULL AS has_login,
    (permission_grants IS NOT NULL OR permission_revokes IS NOT NULL OR ip_allowlist IS NOT NULL) AS has_explicit_permissions,
    is_review_account, deleted_at IS NOT NULL AS is_deleted FROM public.users`,
  sourceOAuth: `SELECT user_id, upper(provider::text) AS provider, ${oauthDigest('provider_id')} AS "externalId"
    FROM legacy.user_oauth_providers`,
  targetOAuth: `SELECT user_id, provider::text, ${oauthDigest('external_id')} AS "externalId"
    FROM public.oauth_identities`,
};

// The caller must pass a dedicated, idle connection to a stopped staging
// copy containing both schemas. No credential, role or user field is written.
export async function rehearseIdentityPolicy(client, { maxRows = CAP, approvedOwnerId = null } = {}) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid row cap');
  if (approvedOwnerId !== null && !validOwner(approvedOwnerId)) throw new RangeError('Invalid approved owner id');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const { rows } = await client.query(`
      SELECT n.nspname AS ns, c.relname AS relation, a.attname AS field
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      WHERE n.nspname IN ('legacy','public') AND c.relkind='r' AND c.relpersistence='p'
        AND c.relname=ANY($1::text[])
    `, [['alembic_version', 'users', 'user_oauth_providers', 'oauth_identities']]);
    for (const [schema, version] of [['legacy', '0064'], ['public', '1058']]) {
      const stage = schema === 'legacy' ? 'source' : 'target';
      const requirements = Object.entries(required[schema]).flatMap(([table, fields]) => fields.map(field => [table, field]));
      const missing = requirements.filter(([table, field]) => !rows.some(r => r.ns === schema && r.relation === table && r.field === field));
      if (missing.length) {
        return stop(stage, Object.fromEntries(missing.map(([table, field]) => ['missing:' + table + '.' + field, 1])));
      }
      const { rows: versions } = await client.query(`SELECT version_num FROM ${schema}.alembic_version LIMIT 2`);
      if (versions.length !== 1 || versions[0].version_num !== version) return one(stage, 'unexpected-staging-revision');
    }
    const input = { approvedOwnerId };
    for (const [key, sql] of Object.entries(querySpec)) {
      const { rows: selected } = await client.query(sql + ' LIMIT $1', [maxRows + 1]);
      if (selected.length > maxRows) return one(key.startsWith('source') ? 'source' : 'target', 'staging-row-cap-exceeded:' + key);
      input[key] = selected;
    }
    const result = compareIdentityPolicy(input);
    if (result.result === 'blocked') return result;
    const { canonicalFor } = planMergeAliases(input.sourceUsers, { maxRows });
    if (!canonicalFor) return one('source', 'invalid-merge-graph');
    const source = new Map(input.sourceUsers.map(row => [row.id, row]));
    const blockers = {};
    const note = name => { blockers[name] = (blockers[name] ?? 0) + 1; };
    for (const user of input.targetUsers) {
      if (canonicalFor(user.id) !== user.id) continue;
      if (user.is_deleted !== false) note('canonical-target-is-deleted');
      // Both a missing source flag and an unverified mailbox require an
      // explicit re-verification decision, not an automatically ready login.
      if (user.email !== null && source.get(user.id).is_email_verified !== true) note('unverified-source-email-needs-disposition');
    }
    return Object.keys(blockers).length ? stop('target', blockers) : result;
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  const { PGHOST, PGDATABASE, PGUSER, CLEANPAY_APPROVED_OWNER_ID } = process.env;
  if (process.argv.length !== 3 || process.argv[2] !== '--stopped-staging-copy' || !PGHOST || !PGDATABASE || !PGUSER) {
    console.error('Use --stopped-staging-copy and explicit PGHOST, PGDATABASE and PGUSER for an isolated restored copy.');
    return 1;
  }
  const ownerId = CLEANPAY_APPROVED_OWNER_ID === undefined ? null : Number(CLEANPAY_APPROVED_OWNER_ID);
  if (ownerId !== null && (!/^[1-9][0-9]{0,9}$/u.test(CLEANPAY_APPROVED_OWNER_ID) || !validOwner(ownerId))) {
    console.error('Approved owner, if needed, must be a positive source SQL integer; no auto-selection.');
    return 1;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await rehearseIdentityPolicy(client, { approvedOwnerId: ownerId });
    console.log(JSON.stringify(result, null, 2));
    return result.result === 'blocked' ? 2 : 0;
  } catch {
    // pg error details may include values and are deliberately suppressed.
    console.error('Identity rehearsal failed; verify the isolated copy, schema and read permissions.');
    return 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
