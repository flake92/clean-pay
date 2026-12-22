import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { planNotificationArchive, rehearseNotificationArchive } from './rehearse-notification-archive.mjs';

const asOf='2026-12-11T13:00:00.000000Z', sent='2026-12-10T12:00:00.123456Z', deadline='2026-12-20T12:00:00.123457Z';
const user={id:61841,has_email:true,is_email_verified:true,reminder_enabled:true,reminder_since:sent,
  service_enabled:false,news_enabled:false,news_since:null};
const reminder={id:332,user_id:61841,subscription_id:503,days_before:7,state:'SENT',expire_at_snapshot:deadline,
  due_at:sent,sent_at:sent,canceled_at:null};
const delivery={id:'9007199254740993',user_id:61841,channel:'EMAIL',category:'NEWS',push_subscription_id:null,
  state:'PROCESSING',expires_at:deadline,sent_at:null};

function testInput() { return {users:[{...user}],reminders:[{...reminder}],deliveries:[{...delivery}],feed:[],push:[]}; }

test('keeps negative preferences and sent facts but enables neither contact nor queue replay',()=>{
  const result=planNotificationArchive(testInput(),{asOf});
  assert.equal(result.report.result,'notification-archive-plan-only');
  assert.equal(result.preferences[0].reminder_policy,'REVIEW_SOURCE_ON');
  assert.equal(result.preferences[0].service_policy,'PRESERVE_SOURCE_OFF');
  assert.equal(result.preferences[0].can_contact,false);
  assert.equal(result.report.counts.recordedSent,1);
  assert.equal(result.report.counts.heldQueue,1);
  assert.ok(result.history.every(r=>!r.replay_allowed));
  assert.equal(result.history[1].source_id,'9007199254740993');
  assert.doesNotMatch(JSON.stringify(result.report),/61841|9007199/);
});

test('rejects invented sent fact, duplicate reminder identity and false consent timestamp',()=>{
  const v=testInput();
  v.deliveries[0].sent_at=sent;
  v.reminders.push({...reminder,id:333});
  assert.deepEqual(planNotificationArchive(v,{asOf}).report.blockers, {
    'duplicate-reminder-identity':1,'invalid-delivery-metadata':1,
  });
  const w=testInput();
  w.users[0].news_since=sent;
  assert.equal(planNotificationArchive(w,{asOf}).report.blockers['invalid-source-notification-preference'],1);
});

async function fixture(t) {
  const db=new PGlite(); t.after(()=>db.close());
  await db.exec(`
    CREATE SCHEMA legacy;
    CREATE TABLE legacy.alembic_version(version_num text);
    CREATE TABLE public.alembic_version(version_num text);
    INSERT INTO legacy.alembic_version VALUES ('0064');
    INSERT INTO public.alembic_version VALUES ('1058');
    CREATE TABLE legacy.users(id int,email text,is_email_verified boolean,subscription_expiration_email_enabled boolean,
      subscription_expiration_email_enabled_at timestamptz,email_service_notifications_enabled boolean,
      email_news_enabled boolean,email_news_enabled_at timestamptz);
    CREATE TABLE legacy.subscription_email_reminders(id int,user_id int,subscription_id int,days_before int,state text,
      expire_at_snapshot timestamptz,due_at timestamptz,sent_at timestamptz,canceled_at timestamptz,processing_token_hash text);
    CREATE TABLE legacy.notification_deliveries(id bigint,user_id int,channel text,category text,push_subscription_id int,state text,
      expires_at timestamptz,sent_at timestamptz,html_body text,dedupe_key text);
    CREATE TABLE legacy.notification_feed_items(id bigint,user_id int,category text,read_at timestamptz,deleted_at timestamptz,text_html text);
    CREATE TABLE legacy.web_push_subscriptions(id int,user_id int,last_success_at timestamptz,endpoint text,auth text,p256dh text);
    CREATE TABLE public.users(id int,marketing_opt_out boolean);
    CREATE TABLE public.notification_deliveries(id bigint,state text);
    INSERT INTO legacy.users VALUES(61841,'private-fixture@example.test',true,true,'${sent}',false,false,NULL);
    INSERT INTO legacy.subscription_email_reminders VALUES(332,61841,503,7,'SENT','${deadline}','${sent}','${sent}',NULL,'synthetic-lease');
    INSERT INTO legacy.notification_deliveries VALUES(9007199254740993,61841,'PUSH','NEWS',991,'PROCESSING','${deadline}',NULL,'private-body','private-dedupe');
    INSERT INTO legacy.notification_feed_items VALUES(9007199254740994,61841,'NEWS','${sent}','${sent}','private-feed');
    INSERT INTO legacy.web_push_subscriptions VALUES(991,61841,'${sent}','https://push.invalid/fixture','private-auth','private-key');
    INSERT INTO public.users VALUES (61841,true);
    INSERT INTO public.notification_deliveries VALUES (1,'PENDING');
  `);
  return db;
}

test('round-trips both private metadata tables, not contact fields or queue rows',async t=>{
  const db=await fixture(t); const calls=[];
  let stored;
  const report=await rehearseNotificationArchive({async query(sql,params){
    calls.push(sql.trim());
    const res=await db.query(sql,params);
    if(sql.trim().startsWith('INSERT INTO pg_temp.cleanpay_notification_history')) {
      stored=(await db.query(`SELECT source_id::text,state,replay_allowed,to_char(sent_at,'US') AS ms
        FROM pg_temp.cleanpay_notification_history ORDER BY kind`)).rows;
    }
    return res;
  }},{asOf});
  assert.equal(report.result,'notification-archive-rehearsed-and-rolled-back');
  assert.deepEqual(report.counts,{preferences:1,events:4,recordedSent:1,heldQueue:1,pushDevicesNeedReenrollment:1});
  assert.ok(stored.every(row=>!row.replay_allowed));
  assert.equal(stored.find(r=>r.source_id==='332').ms,'123456');
  assert.equal(stored.find(r=>r.source_id==='9007199254740993').state,'PROCESSING');
  assert.ok(calls.filter(s=>s.startsWith('INSERT')).every(s=>s.startsWith('INSERT INTO pg_temp.')));
  assert.equal(calls.at(-1),'ROLLBACK');
  assert.doesNotMatch(calls.join('\n'),/processing_token_hash|html_body|text_html|dedupe_key|p256dh|\bendpoint\b/);
  assert.doesNotMatch(JSON.stringify(report),/61841|9007199|fixture|private/);
  assert.equal((await db.query("SELECT to_regclass('pg_temp.cleanpay_notification_history')::text AS name")).rows[0].name,null);
  assert.deepEqual((await db.query('SELECT state FROM public.notification_deliveries')).rows,[{state:'PENDING'}]);
  assert.deepEqual((await db.query('SELECT marketing_opt_out FROM public.users')).rows,[{marketing_opt_out:true}]);
});

test('rejects mismatched push owner and wrong target revision; late failure rolls back both archives',async t=>{
  const db=await fixture(t);
  await db.exec('UPDATE legacy.web_push_subscriptions SET user_id=123');
  assert.equal((await rehearseNotificationArchive(db,{asOf})).blockers['invalid-push-metadata'],1);
  await db.exec("UPDATE legacy.web_push_subscriptions SET user_id=61841; UPDATE public.alembic_version SET version_num='1057'");
  assert.equal((await rehearseNotificationArchive(db,{asOf})).blockers['unexpected-notification-revision:public'],1);
  await db.exec("UPDATE public.alembic_version SET version_num='1058'");
  let inserted=false;
  await assert.rejects(rehearseNotificationArchive({async query(sql,params){
    if(inserted && sql.trim().startsWith('WITH expected AS MATERIALIZED')) throw new Error('injected-late-failure');
    const result=await db.query(sql,params);
    if(sql.trim().startsWith('INSERT INTO pg_temp.cleanpay_notification_history')) inserted=true;
    return result;
  }},{asOf}),/injected-late-failure/);
  assert.equal(inserted,true);
  const names=(await db.query(`SELECT to_regclass('pg_temp.cleanpay_notification_history')::text AS history,
    to_regclass('pg_temp.cleanpay_notification_preferences')::text AS preferences`)).rows[0];
  assert.deepEqual(names,{history:null,preferences:null});
});
