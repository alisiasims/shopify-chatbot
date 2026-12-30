import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = pathName => readFileSync(path.join(root, pathName), 'utf8');
const transpile = src => ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const shopifySrc = source('src/lib/shop/shopify.ts');
const toolsSrc = source('src/lib/shop/tools.ts');
const between = (src,start,end) => src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)));
const shippingHelpers = toolsSrc.slice(toolsSrc.indexOf('// Hash the normalized destination'), toolsSrc.indexOf('function reuseShippingOrder')) +
  toolsSrc.slice(toolsSrc.indexOf('function reuseShippingOrder'), toolsSrc.indexOf('\n}', toolsSrc.indexOf('function reuseShippingOrder'))+2);
const orderBranch = between(toolsSrc,'    case "create_order":','    case "exchange_quote":');
const items=[{variant_id:'123',quantity:1}];
const input={items,delivery_title:'FedEx same title',first_name:'Test',email:'qa@example.invalid',country:'AT',city:'Vienna',zip:'1010',address1:'Test street 1'};
const ctx=()=>({sessionId:'synthetic',channel:'web',out:{products:[]}});

function shopHarness() {
  const calls=[];
  const exports={};
  vm.runInNewContext(transpile(shopifySrc),{
    exports,console,process:{env:{SHOPIFY_STORE_DOMAIN:'test.invalid',SHOPIFY_ADMIN_TOKEN:'test-only'}},
    fetch:async(_url,init)=>{
      const body=JSON.parse(init.body);calls.push(body.query);
      if(!body.query.includes('draftOrderCalculate')) throw Error('Unexpected non-calculate API call');
      return {ok:true,json:async()=>({data:{draftOrderCalculate:{calculatedDraftOrder:{
        subtotalPriceSet:{shopMoney:{amount:'149'}},availableShippingRates:[{handle:'mock',title:'FedEx same title',price:{amount:'12.30'}}]
      },userErrors:[]}}})};
    }
  });
  return {api:exports,calls};
}
function orderHarness() {
  const {api}=shopHarness(), rows=new Map(),calls=[], logs=[];
  const scope={createHash,shippingCountryCode:api.shippingCountryCode,parseShippingQuote:api.parseShippingQuote,
    console:{log:s=>logs.push(s)}, Date, setTimeout:fn=>{fn();}, 
    prisma:{setting:{
      findUnique:async({where})=>rows.get(where.key)??null,
      create:async({data})=>{if(rows.has(data.key))throw Error('duplicate');rows.set(data.key,{...data,updatedAt:new Date()});},
      update:async({where,data})=>rows.set(where.key,{...data,updatedAt:new Date()}),
      delete:async({where})=>rows.delete(where.key)
    },chatSession:{update:async()=>{}}},
    str:v=>typeof v==='string'?v.trim():v==null?'':String(v),
    findVariant:async()=>({product:{handle:'mock'}}),
    createOrder:async opts=>{calls.push(opts);return{name:'MOCK-'+calls.length,total:'160 EUR',delivery:'FedEx same title (12.30 EUR)',paymentUrl:'https://test.invalid/'+calls.length}},
    notifyTeam:async()=>{},CHANNEL_RU:{}
  };
  const exec=vm.runInNewContext(transpile(shippingHelpers+'\nasync function execute(name,input,ctx){switch(name){'+orderBranch+'}}')+'\nexecute',scope);
  return {run:async payload=>JSON.parse(await exec('create_order',payload,ctx())),calls,rows,logs};
}

test('same carrier/title but different country must never return the old draft', async()=>{
  const h=orderHarness();
  const a=await h.run(input);
  const b=await h.run({...input,country:'AU',city:'Sydney',zip:'2000'});
  assert.equal(a.order,'MOCK-1');assert.equal(b.order,'MOCK-2');
  assert.deepEqual(h.calls.map(c=>c.address.country),['AT','AU']);
});
test('same normalized destination and optional matching/missing quote reuse once', async()=>{
  const h=orderHarness();
  const a=await h.run({...input,delivery_quote:'12.30 EUR'});
  const b=await h.run({...input,country:'at',city:' VIENNA ',zip:'10 10',address1:'test   STREET 1'});
  const c=await h.run({...input,delivery_quote:'12.3 eur'});
  assert.equal(a.order,b.order);assert.equal(a.order,c.order);assert.equal(h.calls.length,1);
  const key=[...h.rows.keys()][0];
  assert.match(key,/^order_once:synthetic:destination:[a-f0-9]{64}$/);
  assert.doesNotMatch(key,/vienna|street|1010/i);
  assert.doesNotMatch(h.logs.join(' '),/test\.invalid|test street|1010/i);
});
test('a different city, postcode or street is a different destination',async()=>{
  const h=orderHarness();
  await h.run(input);
  await h.run({...input,city:'Graz'});
  await h.run({...input,zip:'1020'});
  await h.run({...input,address1:'Test street 2'});
  assert.equal(h.calls.length,4);
});
test('changed or invalid quote cannot reuse or create a second draft for the same destination',async()=>{
  const h=orderHarness();
  await h.run(input);
  const changed=await h.run({...input,delivery_quote:'13.30 EUR'});
  const invalid=await h.run({...input,delivery_quote:'12.30 USD'});
  assert.match(changed.error,/different or unverified delivery price/i);
  assert.match(invalid.error,/exact EUR price/i);
  assert.equal(h.calls.length,1);
});
test('an in-progress duplicate never claims a second order after waiting',async()=>{
  const h=orderHarness();await h.run(input);
  const row=[...h.rows.values()][0];row.value='pending';
  const deferred=await h.run(input);
  assert.match(deferred.error,/still being made/);assert.equal(h.calls.length,1);
});
test('a stale customer quote is revalidated by Shopify before any draft-order mutation',async()=>{
  const h=shopHarness();
  const quote=h.api.parseShippingQuote('13.30 EUR');
  assert.equal(quote.cents,1330);assert.equal(quote.currency,'EUR');
  const result=await h.api.createOrder({items,address:{country:'AT'},deliveryTitle:'FedEx same title',deliveryQuote:quote,tags:[]});
  assert.match(result.error,/delivery price changed/i);
  assert.equal(h.calls.length,1);assert.match(h.calls[0],/draftOrderCalculate/);
});

test('recent exact legacy pending or completed draft is never reused or duplicated', async()=>{
  for (const value of ['pending', JSON.stringify({order:'OLD',payment_url:'https://test.invalid/old'})]) {
    const h=orderHarness();
    h.rows.set('order_once:synthetic:123x1:FedEx same title',{value,updatedAt:new Date()});
    const result=await h.run(input);
    assert.match(result.error,/previous version/);
    assert.equal(h.calls.length,0);
    assert.equal(result.payment_url,undefined);
  }
});
test('expired or unrelated legacy keys do not block a new destination order',async()=>{
  const h=orderHarness();
  h.rows.set('order_once:synthetic:123x1:FedEx same title',{value:'pending',updatedAt:new Date(Date.now()-16*60e3)});
  h.rows.set('order_once:other:123x1:FedEx same title',{value:'pending',updatedAt:new Date()});
  const result=await h.run(input);
  assert.equal(result.order,'MOCK-1');assert.equal(h.calls.length,1);
});
