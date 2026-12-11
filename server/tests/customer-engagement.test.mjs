import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createCustomerEngagement, isCustomerEngagementPublicPath, engagementDesignSupported } from '../src/customer-engagement.js';
import { AppError, errorResponse } from '../src/security.js';

const ORIGIN = 'https://engagement.example.test';
const KEY = 'f4'.repeat(32); // Isolated test-only capability key, no real credentials.
const design = heading => ({accent:'#2463eb',background:'#ffffff',logoUrl:'',heading,language:'en',blocks:['contact','delivery','shipping','payment'].map(type=>({id:type,type,title:type,body:'',visible:true}))});
function fixture(options={}) {
  const storeId=randomUUID(),ownerId=randomUUID(),foreign=randomUUID();
  const row={id:storeId,owner_id:ownerId,shop_domain:'engagement-fixture.myshopify.com',plan:'standard',consent:true};
  const user={id:ownerId,email:'engagement-fixture@example.test'};
  const state={resources:[],publications:[],visitors:[],assignments:[],launches:[],answers:[],outcomes:[],checkouts:[],attempts:[],rates:new Map()};
  const calls=[];
  const result=rows=>({rows});
  const pool={
    async query(sql,args=[]) {
      const tag=/\/\* engagement:([\w-]+) \*\//.exec(sql)?.[1];
      calls.push({tag,sql,args});
      if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)||sql.startsWith('SET LOCAL')) return result([]);
      switch(tag) {
        case 'schema': return result(options.schema===false?[]:[Object.fromEntries(['migrations','publications','visitors','assignments','launches','answers','outcomes','limits','checkouts','attempts'].map(x=>[x,x]))]);
        case 'version': return result([{version:12}]);
        case 'rate': {const bucket=`${args[0]}:${args[1]}`;const hits=(state.rates.get(bucket)||0)+1;state.rates.set(bucket,hits);return result([{hits}]);}
        case 'resource': return result(state.resources.filter(x=>x.store_id===args[0]&&x.id===args[1]));
        case 'publication': return result(state.publications.filter(x=>x.id===args[0]&&x.enabled&&(args.length===1||x.store_id===args[1])));
        case 'active-resource': case 'existing': return result(state.publications.filter(x=>x.store_id===args[0]&&x.resource_id===args[1]&&x.enabled));
        case 'publish': {const [id,store_id,owner_id,resource_id,kind,resource_version,snapshot,dependencies]=args;state.publications.push({id,store_id,owner_id,resource_id,kind,resource_version,snapshot:JSON.parse(snapshot),dependencies:JSON.parse(dependencies),enabled:true,published_at:new Date()});return result([]);}
        case 'unpublish': {const found=state.publications.filter(x=>x.store_id===args[0]&&x.resource_id===args[1]&&x.enabled);for(const pub of found){pub.enabled=false;pub.revoked_at=new Date();}return result(found.map(x=>({id:x.id})));}
        case 'visitor': return result(state.visitors.filter(x=>x.store_id===args[0]&&x.id===args[1]));
        case 'new-visitor': {const [id,store_id,capability_hash,consent_version,expires_at]=args;state.visitors.push({id,store_id,capability_hash,consent_version,expires_at});return result([]);}
        case 'visit-lock': return result([]);
        case 'assignment': return result(state.assignments.filter(x=>x.store_id===args[0]&&x.experiment_resource_id===args[1]&&x.visitor_id===args[2]));
        case 'assignment-id': return result(state.assignments.filter(x=>x.store_id===args[0]&&x.id===args[1]));
        case 'new-assignment': {const [id,store_id,visitor_id,experiment_resource_id,experiment_publication_id,design_publication_id,variant]=args;if(!state.assignments.some(x=>x.store_id===store_id&&x.visitor_id===visitor_id&&x.experiment_resource_id===experiment_resource_id))state.assignments.push({id,store_id,visitor_id,experiment_resource_id,experiment_publication_id,design_publication_id,variant});return result([]);}
        case 'launch': return result(state.launches.filter(x=>x.store_id===args[0]&&x.visitor_id===args[1]&&x.link_publication_id===args[2]));
        case 'resolve-launch': return result(state.launches.filter(x=>x.store_id===args[0]&&x.request_id===args[1]));
        case 'new-launch': {const [id,store_id,visitor_id,link_publication_id,assignment_id,request_id,items]=args;state.launches.push({id,store_id,visitor_id,link_publication_id,assignment_id,request_id,items:JSON.parse(items)});return result([]);}
        case 'answer': return result(state.answers.filter(x=>x.store_id===args[0]&&x.visitor_id===args[1]&&x.survey_publication_id===args[2]));
        case 'new-answer': {const [id,store_id,visitor_id,survey_publication_id,answer_index]=args;const old=state.answers.find(x=>x.store_id===store_id&&x.visitor_id===visitor_id&&x.survey_publication_id===survey_publication_id);if(old)return result([]);state.answers.push({id,store_id,visitor_id,survey_publication_id,answer_index});return result([{id}]);}
        case 'checkout': return result(state.checkouts.filter(x=>x.id===args[0]));
        case 'attempt': return result(state.attempts.filter(x=>x.store_id===args[0]&&x.command_key===args[1]));
        case 'outcome': {const [checkout_id,store_id,launch_id,assignment_id,attempt_id,gross_minor,paid_at]=args;if(state.outcomes.some(x=>x.checkout_id===checkout_id||x.launch_id===launch_id&&x.store_id===store_id))return result([]);state.outcomes.push({checkout_id,store_id,launch_id,assignment_id,attempt_id,gross_minor,paid_at});return result([{checkout_id}]);}
        case 'list': return result(state.publications.filter(x=>x.store_id===args[0]));
        case 'answer-counts': return result([]);
        case 'experiment-counts': return result([]);
        default: throw new Error(`Unexpected fixture SQL: ${sql}`);
      }
    },
    async connect(){return {query:pool.query,release(){}};},
  };
  const models={async storeRow(uid,id){if(options.access===false||uid!==ownerId||id!==storeId)throw new AppError('not_found','Owned store unavailable.',404);return {...row};},async audit(){}};
  const shopperAuthority={async context(id){if(options.access===false||id!==storeId)throw new Error('fixture-private');return {row:{...row},user,deadline:Date.now()+20000};}};
  const nativeCalls=[];
  const shopify={async withCheckoutOwnership(original,authorize,work){await authorize();assert.equal(original.id,storeId);return work({shop:row.shop_domain,shopId:'gid://shopify/Shop/123',deadline:Date.now()+20000,async read(query,variables){nativeCalls.push({query,variables});if(options.nativeThrows)throw new Error('secret provider payload');return {shop:{id:'gid://shopify/Shop/123',myshopifyDomain:row.shop_domain,currencyCode:'USD'},nodes:[{__typename:'ProductVariant',id:variables.ids[0],price:'12.34',taxable:true,requiresComponents:false,inventoryItem:{requiresShipping:true},product:{id:options.wrongProduct?'gid://shopify/Product/999':'gid://shopify/Product/456',status:'ACTIVE',requiresSellingPlan:false,sellingPlanGroups:{nodes:[]}}}]};}});}};
  const review={async current(){return {id:randomUUID(),enabled:true,store_id:storeId,owner_id:ownerId,shop_domain:row.shop_domain,shop_id:'gid://shopify/Shop/123',allowed_variants:['gid://shopify/ProductVariant/789'],expires_at:new Date(Date.now()+86400000),shipping_resource_id:randomUUID(),shipping_version:1};}};
  const checkout={configured:options.checkout!==false,async schemaReady(){return true;},async storeInfo(){return {paymentsEnabled:true,schemaReady:true,sourceImplemented:true};},async create(){throw new Error('Competing create prohibited in engagement tests');},async pay(){throw new Error('Payments prohibited');}};
  const controller=createCustomerEngagement({pool,models,shopperAuthority,shopify:options.provider===false?undefined:shopify,shopperReview:review,shopperCheckout:checkout,env:{APP_ORIGIN:ORIGIN,MULCH_CUSTOMER_ENGAGEMENT_KEY:KEY,...options.env}});
  function add(kind,config,store=storeId){const item={id:randomUUID(),store_id:store,kind,title:`Fixture ${kind}`,version:1,status:'draft',config};state.resources.push(item);return item;}
  const session={user};
  async function publish(item,extra={}){return controller.publish(session,row,item.id,{version:item.version,confirmed:true,...extra});}
  return {storeId,ownerId,foreign,row,user,state,calls,nativeCalls,pool,controller,add,publish,session};
}
async function loopback(f,work){
  const server=createServer(async(req,res)=>{try{
    const url=new URL(req.url,'http://fixture.invalid');
    const protectedRoute=url.pathname.startsWith('/api/stores/');
    const context=protectedRoute&&req.headers['x-fixture-owner']==='yes'?{session:f.session,row:f.row}:{};
    if(protectedRoute&&req.method==='POST'&&req.headers['x-fixture-csrf']!=='yes')throw new AppError('csrf_invalid','Fixture parent gate',403);
    if(!await f.controller.handle(req,res,url,context)){res.writeHead(404);res.end('{}');}
  }catch(error){errorResponse(res,error);}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  async function request(path,{method='GET',body,capability,cookie,origin=ORIGIN,owner=false,csrf=true,headers={}}={}){
    const response=await fetch(base+path,{method,headers:{...(body?{'Content-Type':'application/json'}:{}),...(origin?{Origin:origin}:{}),...(owner?{'X-Fixture-Owner':'yes'}:{}),...(csrf?{'X-Fixture-Csrf':'yes'}:{}),...(capability?{'X-Mulch-Engagement-Capability':capability}:{}),...(cookie?{Cookie:cookie}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
    return {status:response.status,headers:response.headers,data:await response.json()};
  }
  try{return await work(request);}finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
async function graph(f){
  const a=f.add('checkout-design',design('Design A')),b=f.add('checkout-design',design('Design B'));
  await f.publish(a);await f.publish(b);
  const survey=f.add('survey',{question:'How did you find us?',answers:['Search','Referral'],required:false});const sp=await f.publish(survey);
  const experiment=f.add('experiment',{variantA:a.id,variantB:b.id,splitPercent:50,metric:'checkout-conversion'});const ep=await f.publish(experiment);
  const link=f.add('buy-link',{productId:'gid://shopify/Product/456',title:'Buy reviewed product',quantity:2});const lp=await f.publish(link,{variantId:'gid://shopify/ProductVariant/789',experimentId:experiment.id,surveyId:survey.id});
  return {a,b,survey,sp,experiment,ep,link,lp};
}

test('public matcher is an exact dedicated allowlist, never auth or shopper prefix bypass',()=>{
  const id=randomUUID();assert.equal(isCustomerEngagementPublicPath(`/api/engagement/links/${id}/visit`),true);
  for(const path of ['/api/stores/x/customer-engagement','/api/engagement/links/no','/api/engagement/links/'+id+'/pay','/api/engagement/links/'+id+'/visit/extra','/api/shopper/stores/'+id])assert.equal(isCustomerEngagementPublicPath(path),false);
});
test('older schema and absent capability key remain operational and fail closed',async()=>{
  for(const opts of [{schema:false},{env:{MULCH_CUSTOMER_ENGAGEMENT_KEY:''}},{env:{PAYLOAD_ENCRYPTION_KEY:KEY}}]){
    const f=fixture(opts);await loopback(f,async request=>{
      const state=await request(`/api/stores/${f.storeId}/customer-engagement`,{owner:true});assert.equal(state.status,200);assert.equal(state.data.nativeVerified,false);assert.deepEqual(state.data.publications,[]);
      const publicCall=await request('/api/engagement/links/'+randomUUID());assert.equal(publicCall.status,503);
    });assert.equal(f.nativeCalls.length,0);
  }
});
test('merchant publication requires parent owner/CSRF and explicit confirmed saved version; drafts never auto publish',async()=>{
  const f=fixture(),survey=f.add('survey',{question:'Choose',answers:['One','Two'],required:false});
  await loopback(f,async request=>{
    const path=`/api/stores/${f.storeId}/customer-engagement/${survey.id}/publish`;
    assert.equal((await request(path,{method:'POST',body:{version:1,confirmed:true}})).status,401);
    assert.equal((await request(path,{method:'POST',owner:true,csrf:false,body:{version:1,confirmed:true}})).status,403);
    assert.equal((await request(path,{method:'POST',owner:true,body:{version:1,confirmed:false}})).status,400);
    assert.equal((await request(path,{method:'POST',owner:true,body:{version:2,confirmed:true}})).status,409);
    assert.equal(f.state.publications.length,0);
    assert.equal((await request(path,{method:'POST',owner:true,body:{version:1,confirmed:true}})).status,200);
  });assert.equal(survey.status,'draft');
});
test('unpublished/foreign/unsupported dependencies are rejected',async()=>{
  const f=fixture(),a=f.add('checkout-design',design('A')),b=f.add('checkout-design',design('B'),f.foreign);
  const experiment=f.add('experiment',{variantA:a.id,variantB:b.id,splitPercent:50,metric:'average-order-value'});
  await assert.rejects(()=>f.publish(experiment),error=>error.code==='engagement_dependency_unpublished');
  const invalid=f.add('checkout-design',{...design('Unsupported'),blocks:[...design('x').blocks,{id:'express',type:'express',title:'',body:'',visible:true}]});
  assert.equal(engagementDesignSupported(invalid.config),false);await assert.rejects(()=>f.publish(invalid),error=>error.code==='engagement_design_unsupported');
  await assert.rejects(()=>f.publish(f.add('offer',{type:'upsell'})),error=>error.code==='engagement_unsupported');
  await assert.rejects(()=>f.publish(f.add('survey',{question:'Choose',answers:['same','same'],required:false})),error=>error.code==='engagement_survey_invalid');
});
test('buy links require installed existing checkout and exact native product proof; errors sanitized',async()=>{
  for(const opts of [{checkout:false},{provider:false},{wrongProduct:true},{nativeThrows:true}]){
    const f=fixture(opts),link=f.add('buy-link',{productId:'gid://shopify/Product/456',title:'Buy',quantity:1});
    await loopback(f,async request=>{const response=await request(`/api/stores/${f.storeId}/customer-engagement/${link.id}/publish`,{method:'POST',owner:true,body:{version:1,confirmed:true,variantId:'gid://shopify/ProductVariant/789'}});assert.ok(response.status>=400);assert.equal(JSON.stringify(response.data).includes('secret provider payload'),false);});assert.equal(f.state.publications.length,0);
  }
  const f=fixture();await assert.rejects(()=>f.publish(f.add('buy-link',{productId:'gid://shopify/Product/456',title:'Buy',quantity:21}),{variantId:'gid://shopify/ProductVariant/789'}),error=>error.code==='engagement_quantity_unsupported');
});
test('consent visit is executable, persistent, product-specific and exclusively existing Mulch cart route',async()=>{
  const f=fixture(),g=await graph(f);await loopback(f,async request=>{
    const path=`/api/engagement/links/${g.lp.id}`;
    assert.equal((await request(path)).status,200);assert.equal(f.state.visitors.length,0);
    assert.equal((await request(path+'/visit',{method:'POST',body:{consent:false}})).status,403);
    assert.equal((await request(path+'/visit',{method:'POST',body:{consent:true},origin:'https://evil.example.test'})).status,403);
    const first=await request(path+'/visit',{method:'POST',body:{consent:true}});assert.equal(first.status,200);
    const cookie=first.headers.get('set-cookie');assert.match(cookie,/__Host-mulch-engagement-/);assert.match(cookie,/Secure; HttpOnly; SameSite=Lax/);
    const second=await request(path+'/visit',{method:'POST',body:{consent:true},cookie:cookie.split(';')[0]});assert.equal(second.status,200);
    assert.equal(second.data.capability,first.data.capability);assert.equal(second.data.launchId,first.data.launchId);assert.deepEqual(second.data.experiment,first.data.experiment);assert.equal(second.data.checkoutUrl,first.data.checkoutUrl);
    const url=new URL(first.data.checkoutUrl);assert.equal(url.origin,ORIGIN);assert.equal(url.pathname,`/checkout/store/${f.storeId}`);assert.equal(url.search,'');
    const cart=JSON.parse(Buffer.from(url.hash.slice(6),'base64url'));assert.deepEqual(cart.items,[{variantId:'gid://shopify/ProductVariant/789',quantity:2}]);assert.deepEqual(Object.keys(cart).sort(),['items','requestId']);
    assert.equal(f.state.visitors.length,1);assert.equal(f.state.assignments.length,1);assert.equal(f.state.launches.length,1);
    const resolved=await f.controller.resolveCheckout({storeId:f.storeId,requestId:cart.requestId,items:cart.items});assert.equal(resolved.launchId,first.data.launchId);assert.deepEqual(resolved.design,first.data.design);
    await assert.rejects(()=>f.controller.resolveCheckout({storeId:f.storeId,requestId:cart.requestId,items:[{variantId:'gid://shopify/ProductVariant/1',quantity:2}]}),error=>error.code==='engagement_changed');
  });assert.ok(f.nativeCalls.every(call=>call.query.startsWith('query ')));
});
test('cookie-less refresh using returned capability preserves assignment; forged, mismatched and expired capabilities fail closed',async()=>{
  const f=fixture(),g=await graph(f);await loopback(f,async request=>{
    const path=`/api/engagement/links/${g.lp.id}/visit`,one=await request(path,{method:'POST',body:{consent:true}});
    const again=await request(path,{method:'POST',body:{consent:true},capability:one.data.capability});assert.equal(again.data.launchId,one.data.launchId);
    const forged=one.data.capability.slice(0,-1)+(one.data.capability.endsWith('A')?'B':'A');assert.equal((await request(path,{method:'POST',body:{consent:true},capability:forged})).status,404);
    assert.equal((await request(path,{method:'POST',body:{consent:true},capability:one.data.capability,cookie:`__Host-mulch-engagement-${f.storeId}=${forged}`})).status,404);
    f.state.visitors[0].expires_at=new Date(Date.now()-1);assert.equal((await request(path,{method:'POST',body:{consent:true},capability:one.data.capability})).status,404);
    assert.equal(f.state.assignments.length,1);
  });
});
test('saved resource edits and dependency revocation invalidate serving rather than republish or switch designs',async()=>{
  const f=fixture(),g=await graph(f);await loopback(f,async request=>{
    const visit=await request(`/api/engagement/links/${g.lp.id}/visit`,{method:'POST',body:{consent:true}});assert.equal(visit.status,200);
    g.a.version++;assert.equal((await request(`/api/engagement/links/${g.lp.id}`)).status,409);g.a.version--;
    await f.controller.unpublish(f.session,f.row,g.experiment.id,{confirmed:true});
    assert.equal((await request(`/api/engagement/links/${g.lp.id}/visit`,{method:'POST',body:{consent:true},capability:visit.data.capability})).status,404);assert.equal(f.state.assignments.length,1);
  });
});
test('actual survey answers require consent, strict option indexes, one immutable answer and tenant-bound capability',async()=>{
  const f=fixture(),survey=f.add('survey',{question:'Choose',answers:['One','Two'],required:true}),p=await f.publish(survey);
  await loopback(f,async request=>{
    const root=`/api/engagement/surveys/${p.id}`;
    assert.equal((await request(root+'/answers',{method:'POST',body:{answerIndex:0}})).status,403);
    const consent=await request(root+'/consent',{method:'POST',body:{consent:true}});assert.equal(consent.status,200);
    for(const body of [{answerIndex:2},{answerIndex:-1},{answerIndex:'0'},{answerIndex:0,email:'customer@example.test'},{answerIndex:0.5}])assert.ok((await request(root+'/answers',{method:'POST',body,capability:consent.data.capability})).status>=400);
    assert.equal((await request(root+'/answers',{method:'POST',body:{answerIndex:0},capability:consent.data.capability})).status,200);
    const repeat=await request(root+'/answers',{method:'POST',body:{answerIndex:0},capability:consent.data.capability});assert.equal(repeat.data.duplicate,true);
    assert.equal((await request(root+'/answers',{method:'POST',body:{answerIndex:1},capability:consent.data.capability})).status,409);
    f.state.visitors[0].store_id=f.foreign;assert.equal((await request(root+'/answers',{method:'POST',body:{answerIndex:0},capability:consent.data.capability})).status,404);
    assert.equal(f.state.answers.length,1);assert.deepEqual(Object.keys(f.state.answers[0]).sort(),['answer_index','id','store_id','survey_publication_id','visitor_id']);
  });
});
test('anonymous peer rate limits are durable and do not store raw IP or trust forwarding headers',async()=>{
  const f=fixture(),s=f.add('survey',{question:'Choose',answers:['One'],required:false}),p=await f.publish(s);
  await loopback(f,async request=>{let response;for(let n=0;n<25;n++)response=await request(`/api/engagement/surveys/${p.id}/consent`,{method:'POST',body:{consent:true},headers:{'X-Forwarded-For':`203.0.113.${n}`}});assert.equal(response.status,429);});
  assert.ok(f.calls.filter(call=>call.tag==='rate').every(call=>/^[a-f0-9]{64}$/.test(call.args[0])));
});
test('outcomes are recorded only from exact same-store original paid ledger proof; no browser conversion input',async()=>{
  const f=fixture(),g=await graph(f);await loopback(f,async request=>{
    const visit=await request(`/api/engagement/links/${g.lp.id}/visit`,{method:'POST',body:{consent:true}});assert.equal(visit.status,200);
  });const launch=f.state.launches[0],id=randomUUID(),command='a'.repeat(64);
  const checkout={id,store_id:f.storeId,request_id:launch.request_id,provider:'whop',environment:'production',summary:{currency:'usd',items:launch.items},command_hash:command,gross_minor:'2568',tax_minor:'100'};
  f.state.checkouts.push(checkout);
  assert.equal((await f.controller.recordOutcome({checkoutId:id})).recorded,false);
  const paid={id:randomUUID(),store_id:f.storeId,command_key:`mulch-checkout-${id}`,status:'succeeded',counted_at:new Date(),order_reference:`mulch-checkout:${id}`,request_hash:command,payment_id:'pay_fixture',gross_minor:'2568',tax_minor:'100',fee_minor:'72',actual_fee_minor:null,refunded_minor:'0'};f.state.attempts.push(paid);
  assert.equal((await f.controller.recordOutcome({checkoutId:id})).recorded,false);paid.actual_fee_minor='72';
  for(const [field,bad] of [['request_hash','b'.repeat(64)],['gross_minor','2569'],['tax_minor','101'],['refunded_minor','1'],['status','pending']]){const original=paid[field];paid[field]=bad;assert.equal((await f.controller.recordOutcome({checkoutId:id})).recorded,false);paid[field]=original;}
  checkout.summary.items=[{variantId:'gid://shopify/ProductVariant/7',quantity:2}];assert.equal((await f.controller.recordOutcome({checkoutId:id})).recorded,false);checkout.summary.items=launch.items;
  await f.controller.unpublish(f.session,f.row,g.link.id,{confirmed:true}); // Historical order completion must not be interrupted by revocation.
  assert.equal((await f.controller.recordOutcome({checkoutId:id})).recorded,true);assert.equal((await f.controller.recordOutcome({checkoutId:id})).duplicate,true);assert.equal(f.state.outcomes.length,1);assert.equal(f.state.outcomes[0].gross_minor,'2568');
});
test('no generic public outcomes endpoint, query parameters or native checkout destinations accepted',async()=>{
  const f=fixture(),s=f.add('survey',{question:'Choose',answers:['One'],required:false}),p=await f.publish(s);
  await loopback(f,async request=>{
    assert.equal((await request(`/api/engagement/surveys/${p.id}?email=not-accepted`)).status,400);
    assert.equal((await request(`/api/engagement/surveys/${p.id}/pay`,{method:'POST',body:{converted:true}})).status,404);
    assert.equal((await request(`/api/engagement/surveys/${p.id}/visit`,{method:'POST',body:{consent:true}})).status,404);
    assert.equal((await request(`/api/stores/${f.foreign}/customer-engagement`,{owner:true})).status,401);
  });assert.equal(f.nativeCalls.length,0);
});
test('additive migration defines immutable evidence and composite tenant foreign keys without core updates or grants',async()=>{
  const sql=await readFile(new URL('../migrations/012_customer_engagement.sql',import.meta.url),'utf8');
  assert.match(sql,/CREATE TABLE IF NOT EXISTS mulch_engagement_assignments/);assert.match(sql,/UNIQUE\(store_id,experiment_resource_id,visitor_id\)/);assert.match(sql,/FOREIGN KEY\(store_id,visitor_id\)/);assert.match(sql,/ON CONFLICT\(version\) DO NOTHING/);
  assert.doesNotMatch(sql,/\b(?:GRANT|DROP TABLE|DELETE FROM|TRUNCATE|ALTER TABLE mulch_app)\b/i);assert.match(sql,/BEFORE UPDATE OR DELETE/);
});

test('the same consented visitor cannot switch experiment variants across different owned buy links',async()=>{
  const f=fixture(),g=await graph(f),other=f.add('buy-link',{productId:'gid://shopify/Product/456',title:'Another owned link',quantity:1});
  const secondLink=await f.publish(other,{variantId:'gid://shopify/ProductVariant/789',experimentId:g.experiment.id});
  await loopback(f,async request=>{
    const first=await request(`/api/engagement/links/${g.lp.id}/visit`,{method:'POST',body:{consent:true}});
    const second=await request(`/api/engagement/links/${secondLink.id}/visit`,{method:'POST',body:{consent:true},capability:first.data.capability});
    assert.equal(second.status,200);assert.deepEqual(second.data.experiment,first.data.experiment);assert.equal(f.state.assignments.length,1);assert.equal(f.state.launches.length,2);
  });
});
test('a required saved survey is enforced by the trusted checkout resolver, not just the page',async()=>{
  const f=fixture(),survey=f.add('survey',{question:'Choose an option',answers:['One','Two'],required:true}),sp=await f.publish(survey);
  const link=f.add('buy-link',{productId:'gid://shopify/Product/456',title:'Survey required link',quantity:1});
  const lp=await f.publish(link,{variantId:'gid://shopify/ProductVariant/789',surveyId:survey.id});
  await loopback(f,async request=>{
    const visit=await request(`/api/engagement/links/${lp.id}/visit`,{method:'POST',body:{consent:true}});assert.equal(visit.status,200);assert.equal(visit.data.survey.responseRecorded,false);
    const launch=f.state.launches[0],input={storeId:f.storeId,requestId:launch.request_id,items:launch.items};
    await assert.rejects(()=>f.controller.resolveCheckout(input),error=>error.code==='engagement_survey_required');
    assert.equal((await request(`/api/engagement/surveys/${sp.id}/answers`,{method:'POST',body:{answerIndex:1},capability:visit.data.capability})).status,200);
    assert.equal((await f.controller.resolveCheckout(input)).survey.responseRecorded,true);
    const refresh=await request(`/api/engagement/links/${lp.id}/visit`,{method:'POST',body:{consent:true},capability:visit.data.capability});assert.equal(refresh.data.survey.responseRecorded,true);
  });
});
test('direct publication exports also fail closed on absent schema, and expired paid ownership prevents public serving',async()=>{
  const disabled=fixture({schema:false}),draft=disabled.add('survey',{question:'Choose',answers:['One'],required:false});
  await assert.rejects(()=>disabled.publish(draft),error=>error.code==='engagement_unavailable');assert.equal(disabled.state.publications.length,0);
  const options={},f=fixture(options),survey=f.add('survey',{question:'Choose',answers:['One'],required:false}),p=await f.publish(survey);options.access=false;
  await loopback(f,async request=>{const read=await request(`/api/engagement/surveys/${p.id}`);assert.equal(read.status,503);assert.equal(JSON.stringify(read.data).includes('fixture-private'),false);});
});
