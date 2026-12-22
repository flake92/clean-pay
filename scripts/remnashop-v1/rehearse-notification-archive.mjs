const CAP = 25_000;
const maxPg = 9_223_372_036_854_775_807n;
const states = new Set(['PENDING','PROCESSING','RETRY_WAITING','SENT','CANCELED','FAILED']);
const inFlight = new Set(['PENDING','PROCESSING','RETRY_WAITING']);
const categories = new Set(['SERVICE','NEWS']);
const id = n => Number.isInteger(n) && n > 0 && n <= 2_147_483_647;
const bigint = n => typeof n === 'string' && /^[1-9][0-9]{0,18}$/u.test(n) && BigInt(n) <= maxPg;
const instant = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,19) === v.slice(0,19);
const maybeInstant = v => v === null || instant(v);
const blocked = code => ({ result: 'blocked', blockers: { [code]: 1 } });

export function planNotificationArchive({ users, reminders, deliveries, feed, push } = {}, { asOf, maxRows = CAP } = {}) {
  if (!instant(asOf) || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid notification archive scope');
  if (![users,reminders,deliveries,feed,push].every(rows => Array.isArray(rows) && rows.length <= maxRows)) {
    return { report: blocked('notification-source-row-cap-or-input'), preferences: null, history: null };
  }
  const blockers = {};
  const note = code => { blockers[code] = (blockers[code] ?? 0) + 1; };
  const ids = new Set(), preferences = [];
  for (const r of users) {
    if (!r || !id(r.id) || ids.has(r.id) || [r.has_email,r.is_email_verified,r.reminder_enabled,r.service_enabled,r.news_enabled]
      .some(v => typeof v !== 'boolean') || !maybeInstant(r.reminder_since) || !maybeInstant(r.news_since)
      || (r.reminder_enabled !== (r.reminder_since !== null)) || (r.news_enabled !== (r.news_since !== null))
      || (r.reminder_enabled && (!r.has_email || !r.is_email_verified))
      || (r.reminder_since && r.reminder_since > asOf) || (r.news_since && r.news_since > asOf)) {
      note('invalid-source-notification-preference'); continue;
    }
    ids.add(r.id);
    // 0059 can set enabled on verification: a source true flag is not an
    // attestation of consent for another product/channel. Opt-outs are kept.
    preferences.push({ user_id:r.id, source_email_present:r.has_email, source_email_verified:r.is_email_verified,
      source_reminder_enabled:r.reminder_enabled, reminder_since:r.reminder_since,
      source_service_enabled:r.service_enabled, source_news_enabled:r.news_enabled, news_since:r.news_since,
      reminder_policy:r.reminder_enabled ? 'REVIEW_SOURCE_ON' : 'PRESERVE_SOURCE_OFF',
      service_policy:r.service_enabled ? 'REVIEW_SOURCE_ON' : 'PRESERVE_SOURCE_OFF',
      news_policy:r.news_enabled ? 'REVIEW_SOURCE_ON' : 'PRESERVE_SOURCE_OFF',
      can_contact:false });
  }
  const devices = new Map();
  for (const r of push) {
    if (!r || !id(r.id) || devices.has(r.id) || !ids.has(r.user_id) || !maybeInstant(r.last_success_at)
      || (r.last_success_at && r.last_success_at > asOf)) {note('invalid-push-metadata'); continue;}
    devices.set(r.id,r.user_id);
  }
  const history=[], keys=new Set(), reminderKeys=new Set();
  const add = r => {
    const key=r.kind+':'+r.source_id;
    if (keys.has(key)) note('duplicate-notification-history-id');
    else { keys.add(key); history.push({...r, replay_allowed:false}); }
  };
  const facts = (state, sentAt) => states.has(state) && maybeInstant(sentAt) && (state === 'SENT') === (sentAt !== null)
    && (!sentAt || sentAt <= asOf);
  const event = (kind,r,data) => ({ kind,source_id:String(r.id),user_id:r.user_id,state:null,channel:null,category:null,
    sent_at:null,expires_at:null,due_at:null,canceled_at:null,subscription_id:null,days_before:null,push_id:null,
    read_at:null,deleted_at:null,last_success_at:null,...data });
  for (const r of reminders) {
    if (!r || !id(r.id) || !ids.has(r.user_id) || !id(r.subscription_id) || ![1,3,7].includes(r.days_before)
      || !instant(r.expire_at_snapshot) || !instant(r.due_at) || r.due_at > r.expire_at_snapshot
      || !facts(r.state,r.sent_at) || !maybeInstant(r.canceled_at) || (r.canceled_at && r.canceled_at > asOf)) {
      note('invalid-reminder-metadata'); continue;
    }
    const semantic = [r.user_id,r.subscription_id,r.expire_at_snapshot,r.days_before].join(':');
    if (reminderKeys.has(semantic)) {note('duplicate-reminder-identity'); continue;}
    reminderKeys.add(semantic);
    add(event('REMINDER',r,{state:r.state,channel:'EMAIL',category:'SERVICE',sent_at:r.sent_at,expires_at:r.expire_at_snapshot,
      due_at:r.due_at,canceled_at:r.canceled_at,subscription_id:r.subscription_id,days_before:r.days_before}));
  }
  for (const r of deliveries) {
    if (!r || !bigint(r.id) || !ids.has(r.user_id) || !['EMAIL','PUSH'].includes(r.channel) || !categories.has(r.category)
      || !instant(r.expires_at) || !facts(r.state,r.sent_at)
      || (r.channel === 'PUSH' ? devices.get(r.push_subscription_id) !== r.user_id : r.push_subscription_id !== null)) {
      note('invalid-delivery-metadata'); continue;
    }
    add(event('DELIVERY',r,{state:r.state,channel:r.channel,category:r.category,sent_at:r.sent_at,
      expires_at:r.expires_at,push_id:r.push_subscription_id}));
  }
  for (const r of feed) {
    if (!r || !bigint(r.id) || !ids.has(r.user_id) || !categories.has(r.category)
      || !maybeInstant(r.read_at) || !maybeInstant(r.deleted_at)
      || (r.read_at && r.read_at > asOf) || (r.deleted_at && r.deleted_at > asOf)) {note('invalid-feed-metadata'); continue;}
    add(event('FEED',r,{category:r.category,read_at:r.read_at,deleted_at:r.deleted_at}));
  }
  for (const r of push) {
    if (devices.get(r?.id) === r?.user_id && devices.has(r?.id)) {
      add(event('PUSH_DEVICE',r,{channel:'PUSH',last_success_at:r.last_success_at}));
    }
  }
  if (Object.keys(blockers).length) return { report: { result:'blocked',blockers },preferences:null,history:null };
  const counts={preferences:preferences.length,events:history.length,
    recordedSent:history.filter(r=>r.state==='SENT').length,heldQueue:history.filter(r=>inFlight.has(r.state)).length,
    pushDevicesNeedReenrollment:devices.size};
  return { report:{result:'notification-archive-plan-only',counts,blockers:{}}, preferences,history };
}

const via = (f, name = f) => `to_char(${f},'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${name}`;
const selection = {
  users: `SELECT id,email IS NOT NULL AS has_email,is_email_verified,
    subscription_expiration_email_enabled AS reminder_enabled,
    ${via('subscription_expiration_email_enabled_at','reminder_since')},
    email_service_notifications_enabled AS service_enabled,email_news_enabled AS news_enabled,
    ${via('email_news_enabled_at','news_since')} FROM legacy.users`,
  reminders: `SELECT id,user_id,subscription_id,days_before,state,
    ${via('expire_at_snapshot')},${via('due_at')},${via('sent_at')},${via('canceled_at')}
    FROM legacy.subscription_email_reminders`,
  deliveries: `SELECT id::text,user_id,channel,category,push_subscription_id,state,${via('expires_at')},${via('sent_at')}
    FROM legacy.notification_deliveries`,
  feed: `SELECT id::text,user_id,category,${via('read_at')},${via('deleted_at')} FROM legacy.notification_feed_items`,
  push: `SELECT id,user_id,${via('last_success_at')} FROM legacy.web_push_subscriptions`,
};
const prefCols = ['user_id','source_email_present','source_email_verified','source_reminder_enabled','reminder_since',
  'source_service_enabled','source_news_enabled','news_since','reminder_policy','service_policy','news_policy','can_contact'].join(', ');
const eventCols = ['kind','source_id','user_id','state','channel','category','sent_at','expires_at','due_at','canceled_at',
  'subscription_id','days_before','push_id','read_at','deleted_at','last_success_at','replay_allowed'].join(', ');

async function roundtrip(client, table, columns, rows, maxRows) {
  const values = JSON.stringify(rows);
  const projection = `SELECT ${columns} FROM jsonb_populate_recordset(NULL::pg_temp.${table},$1::jsonb)`;
  if (rows.length) await client.query(`INSERT INTO pg_temp.${table}(${columns}) ${projection}`,[values]);
  return (await client.query(`
    WITH expected AS MATERIALIZED (${projection}), saved AS MATERIALIZED (
      SELECT ${columns} FROM pg_temp.${table} LIMIT $2
    )
    SELECT NOT EXISTS (TABLE expected EXCEPT ALL TABLE saved)
      AND NOT EXISTS (TABLE saved EXCEPT ALL TABLE expected) AS exact
  `,[values,maxRows*4+1])).rows[0].exact;
}

// Fixture-only. No CLI, no COMMIT, no SMTP, push endpoint or mutable queue.
export async function rehearseNotificationArchive(client, { asOf, maxRows = CAP } = {}) {
  if (!instant(asOf) || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > CAP) throw new RangeError('Invalid notification archive scope');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query('SET LOCAL row_security = off');
    const { rows: schema } = await client.query(`
      SELECT n.nspname AS ns,c.relname AS table_name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('legacy','public') AND c.relkind='r' AND c.relpersistence='p'
    `);
    const present = (ns, name) => schema.some(row=>row.ns===ns && row.table_name===name);
    if (!present('public','alembic_version') || !['alembic_version','users','subscription_email_reminders',
      'notification_deliveries','notification_feed_items','web_push_subscriptions'].every(name=>present('legacy',name))) {
      return blocked('expected-notification-staging-tables');
    }
    for (const [ns, expected] of [['legacy','0064'],['public','1058']]) {
      const { rows: versions } = await client.query(`SELECT version_num FROM ${ns}.alembic_version LIMIT 2`);
      if (versions.length!==1 || versions[0].version_num!==expected) return blocked('unexpected-notification-revision:'+ns);
    }
    const input={};
    for (const [key, sql] of Object.entries(selection)) {
      const {rows}=await client.query(sql+' LIMIT $1',[maxRows+1]);
      if (rows.length>maxRows) return blocked('notification-row-cap-exceeded:'+key);
      input[key]=rows;
    }
    const plan=planNotificationArchive(input,{asOf,maxRows});
    if (!plan.preferences) return plan.report;
    await client.query(`
      CREATE TEMP TABLE cleanpay_notification_preferences(
        user_id integer PRIMARY KEY,source_email_present boolean NOT NULL,source_email_verified boolean NOT NULL,
        source_reminder_enabled boolean NOT NULL,reminder_since timestamptz,source_service_enabled boolean NOT NULL,
        source_news_enabled boolean NOT NULL,news_since timestamptz,
        reminder_policy text NOT NULL,service_policy text NOT NULL,news_policy text NOT NULL,
        can_contact boolean NOT NULL CHECK(NOT can_contact)
      ) ON COMMIT DROP
    `);
    await client.query(`
      CREATE TEMP TABLE cleanpay_notification_history(
        kind text NOT NULL,source_id bigint NOT NULL,user_id integer NOT NULL,
        state text,channel text,category text,sent_at timestamptz,expires_at timestamptz,due_at timestamptz,canceled_at timestamptz,
        subscription_id integer,days_before integer,push_id integer,read_at timestamptz,deleted_at timestamptz,last_success_at timestamptz,
        replay_allowed boolean NOT NULL CHECK(NOT replay_allowed), PRIMARY KEY(kind,source_id)
      ) ON COMMIT DROP
    `);
    if (!await roundtrip(client,'cleanpay_notification_preferences',prefCols,plan.preferences,maxRows)
      || !await roundtrip(client,'cleanpay_notification_history',eventCols,plan.history,maxRows)) {
      return blocked('notification-archive-roundtrip-mismatch');
    }
    return {result:'notification-archive-rehearsed-and-rolled-back',counts:plan.report.counts,blockers:{}};
  } finally {
    await client.query('ROLLBACK');
  }
}
