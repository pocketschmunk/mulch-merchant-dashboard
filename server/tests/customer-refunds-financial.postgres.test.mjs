import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

// Creates its OWN temporary PG cluster, port and synthetic tables. No environment
// DB URL, .env, live credential, production connection or provider is ever read.
const BIN='/usr/lib/postgresql/16/bin';
const STORE='11111111-1111-4111-8111-111111111111', OWNER='22222222-2222-4222-8222-222222222222';
const CHECKOUT='33333333-3333-4333-8333-333333333333', ATTEMPT='44444444-4444-4444-8444-444444444444';
const SHOP='gid://shopify/Shop/10', ORDER='gid://shopify/Order/20', SALE='gid://shopify/OrderTransaction/40';
const binding={storeId:STORE,ownerId:OWNER,checkoutId:CHECKOUT,attemptId:ATTEMPT,paymentId:'pay_fixture',accountId:'biz_childfixture',shopId:SHOP,shopDomain:'fixture-store.myshopify.com'};
function receipt(id,amount,nativeId,total=amount) {
  const allocations={lines:[],goodsMinor:'0',taxMinor:'0',shippingMinor:'0',otherMinor:amount};
  const identity={version:2,binding,orderId:ORDER,refundId:id,amountMinor:amount,currency:'usd',inventoryPolicy:'no_restock',
    nativeRefund:{id:nativeId,originalTransactionId:SALE,amountMinor:amount,allocations,
      transactions:[{id:`gid://shopify/OrderTransaction/${nativeId.split('/').at(-1)}`,parentId:SALE,amountMinor:amount,gateway:'Whop',manualPaymentGateway:true,kind:'REFUND',status:'SUCCESS'}]}};
  return {identity,whopRefund:{id,amountMinor:amount,status:'succeeded'},whopRefundedMinor:total,orderRefundedMinor:total,
    moneyMovement:false,nativeMutation:false,inventoryMutation:false};
}
const INSERT=`INSERT INTO mulch_customer_refund_reconciliations(refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,
  shop_id,shop_domain,shopify_order_id,shopify_refund_id,original_transaction_id,amount_minor,currency,allocations,intent_hash,receipt,receipt_hash)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'usd',$14::jsonb,$15,$16::jsonb,$17)`;
function params(r) { const i=r.identity;return [i.refundId,ATTEMPT,CHECKOUT,binding.paymentId,STORE,OWNER,binding.accountId,SHOP,binding.shopDomain,ORDER,
  i.nativeRefund.id,SALE,i.amountMinor,JSON.stringify(i.nativeRefund.allocations),'a'.repeat(64),JSON.stringify(r),'b'.repeat(64)]; }
async function freePort() {
  const socket=createServer();await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;
}
test('isolated PG: monetary receipt migration and permanent local financial bounds', {timeout:30000}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mulch-refunds-isolated-pg-')), data=join(directory,'data'), port=await freePort();
  let running=false,pool;
  try {
    execFileSync(`${BIN}/initdb`,['-D',data,'--auth=trust','--no-locale','--encoding=UTF8'],{stdio:'pipe'});
    execFileSync(`${BIN}/pg_ctl`,['-D',data,'-l',join(directory,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port} -k ${directory}`,'-w','start'],{stdio:'pipe'});running=true;
    pool=new pg.Pool({host:'127.0.0.1',port,user:'ubuntu',database:'postgres',max:4,connectionTimeoutMillis:2000});
    await pool.query(`CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY);
      CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY);
      CREATE TABLE mulch_fee_attempts(id uuid PRIMARY KEY,store_id uuid,payment_id text,counted_at timestamptz,gross_minor bigint,refunded_minor bigint);
      CREATE TABLE mulch_shopper_orders(checkout_id uuid PRIMARY KEY,attempt_id uuid,payment_id text,store_id uuid,owner_id uuid,
        account_id text,shop_id text,shop_domain text,shopify_order_id text,state text);
      INSERT INTO mulch_users VALUES('${OWNER}');INSERT INTO mulch_app_stores VALUES('${STORE}');
      INSERT INTO mulch_fee_attempts VALUES('${ATTEMPT}','${STORE}','pay_fixture',clock_timestamp(),1000,1000);
      INSERT INTO mulch_shopper_orders VALUES('${CHECKOUT}','${ATTEMPT}','pay_fixture','${STORE}','${OWNER}','biz_childfixture',
        '${SHOP}','fixture-store.myshopify.com','${ORDER}','recorded');`);
    const old=await readFile(new URL('../migrations/014_customer_refunds.sql',import.meta.url),'utf8');
    const sql=await readFile(new URL('../migrations/023_customer_refund_reconciliation.sql',import.meta.url),'utf8');
    await pool.query(old);
    await t.test('migration runs and repeats harmlessly; legacy schema remains zero-money and untouched',async()=>{
      await pool.query(sql);await pool.query(sql);
      assert.deepEqual((await pool.query('SELECT version FROM mulch_schema_migrations ORDER BY version')).rows,[{version:14},{version:23}]);
      const constraints=(await pool.query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='mulch_customer_refunds'::regclass AND contype='c'")).rows;
      assert.ok(constraints.some(r=>r.definition.includes("'[]'::jsonb")));
    });
    const first=receipt('rf_first','200','gid://shopify/Refund/50');
    await t.test('positive exact financial receipt persists permanently',async()=>{
      await pool.query(INSERT,params(first));
      const row=(await pool.query('SELECT * FROM mulch_customer_refund_reconciliations WHERE refund_id=$1',['rf_first'])).rows[0];
      assert.equal(row.amount_minor,'200');assert.deepEqual(row.receipt,first);
    });
    await t.test('all updates, deletions and marker resets are prohibited',async()=>{
      for(const mutation of ["UPDATE mulch_customer_refund_reconciliations SET amount_minor=1 WHERE refund_id='rf_first'",
        "UPDATE mulch_customer_refund_reconciliations SET receipt=receipt||'{\"moneyMovement\":true}'::jsonb WHERE refund_id='rf_first'",
        "UPDATE mulch_customer_refund_reconciliations SET recorded_at=clock_timestamp() WHERE refund_id='rf_first'",
        "DELETE FROM mulch_customer_refund_reconciliations WHERE refund_id='rf_first'"])
        await assert.rejects(pool.query(mutation),e=>e.code==='23514');
      assert.equal((await pool.query('SELECT count(*) FROM mulch_customer_refund_reconciliations')).rows[0].count,'1');
    });
    await t.test('same native monetary refund cannot be assigned to another Whop refund',async()=>{
      await assert.rejects(pool.query(INSERT,params(receipt('rf_second','200','gid://shopify/Refund/50','400'))),e=>e.code==='23505');
    });
    await t.test('native totals, Whop totals, missing typed binding, and money movement flags are null-safe',async()=>{
      for(const mutate of [r=>{r.identity.binding={...r.identity.binding,paymentId:'pay_foreign'};},r=>{r.identity.nativeRefund.transactions=[];},
        r=>{delete r.identity.nativeRefund.amountMinor;},r=>{r.moneyMovement=true;},r=>{r.nativeMutation=true;},
        r=>{r.orderRefundedMinor='100';},r=>{r.whopRefundedMinor='0';},r=>{r.identity.currency='eur';}]) {
        const r=receipt('rf_bad','200','gid://shopify/Refund/99');mutate(r);
        await assert.rejects(pool.query(INSERT,params(r)),e=>e.code==='23514');
      }
    });
    await t.test('counted original ledger refunds bound independently read Whop evidence',async()=>{
      await pool.query('UPDATE mulch_fee_attempts SET refunded_minor=300 WHERE id=$1',[ATTEMPT]);
      await assert.rejects(pool.query(INSERT,params(receipt('rf_lag','200','gid://shopify/Refund/98','400'))),e=>e.code==='23514');
      await pool.query('UPDATE mulch_fee_attempts SET refunded_minor=1000 WHERE id=$1',[ATTEMPT]);
    });
    await t.test('concurrent receipts cannot collectively exceed original money',async()=>{
      const a=receipt('rf_concurrenta','500','gid://shopify/Refund/51','1000'),b=receipt('rf_concurrentb','500','gid://shopify/Refund/52','1000');
      const results=await Promise.allSettled([pool.query(INSERT,params(a)),pool.query(INSERT,params(b))]);
      assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
      const rejected=results.find(r=>r.status==='rejected');assert.equal(rejected.reason.code,'23514');
      assert.equal((await pool.query('SELECT sum(amount_minor) AS total FROM mulch_customer_refund_reconciliations')).rows[0].total,'700');
    });
    await t.test('missing exact original order/store binding is rejected',async()=>{
      const args=params(receipt('rf_foreign','100','gid://shopify/Refund/97','1000'));args[9]='gid://shopify/Order/999';
      await assert.rejects(pool.query(INSERT,args),e=>e.code==='23514');
    });
  } finally {
    if(pool)await pool.end();
    if(running)execFileSync(`${BIN}/pg_ctl`,['-D',data,'-w','stop','-m','fast'],{stdio:'pipe'});
    await rm(directory,{recursive:true,force:true});
  }
});
