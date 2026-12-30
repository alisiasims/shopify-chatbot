import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(root, 'src/lib/shop/shopify.ts'), 'utf8');
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function harness() {
  const calls = [];
  const exports = {};
  vm.runInNewContext(code, {
    exports, console, process: { env: { SHOPIFY_STORE_DOMAIN: 'test.invalid', SHOPIFY_ADMIN_TOKEN: 'test-only' } },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.variables.input.shippingAddress.countryCode);
      return { ok: true, json: async () => ({ data: { draftOrderCalculate: {
        calculatedDraftOrder: {
          subtotalPriceSet: { shopMoney: { amount: '149' } },
          availableShippingRates: [{ handle: 'mock', title: 'Mock carrier rate', price: { amount: '12.30' } }],
        }, userErrors: [],
      } } }) };
    },
  });
  return { m: exports, calls };
}
const items = [{ variant_id: '123', quantity: 1 }];

test('shipping code is explicit, never a sliced country name or default', () => {
  const {m} = harness();
  for (const [input, expected] of [['AT','AT'], ['AU','AU'], ['EE','EE'], ['in','IN'], [' FI ','FI'], ['IM','IM'], ['XK','XK']])
    assert.equal(m.shippingCountryCode(input), expected);
  for (const input of ['', ' ', undefined, null, 123, 'Austria', 'Australia', 'India', 'EST', 'E1', 'XX', 'ZZ', 'IN/EE', {}])
    assert.equal(m.shippingCountryCode(input), null);
});

test('invalid shipping country cannot reach Shopify quote or order APIs', async () => {
  const {m,calls} = harness();
  for (const country of ['', 'Austria','Australia','ZZ']) {
    await assert.rejects(m.deliveryOptions(items,{country}), /two-letter country code/);
    await assert.rejects(m.createOrder({items,address:{country},deliveryTitle:'Mock carrier rate',tags:[]}), /two-letter country code/);
  }
  assert.deepEqual(calls, []);
});

test('valid country reaches Shopify unchanged; only returned rates are offered', async () => {
  const {m,calls} = harness();
  for (const country of ['AT','AU','EE','in','IM']) {
    const quote = await m.deliveryOptions(items,{country});
    assert.equal(quote.options.length,1);
    assert.equal(quote.options[0].title,'Mock carrier rate');
    assert.equal(quote.options[0].price,'12.30 EUR');
  }
  assert.deepEqual(calls,['AT','AU','EE','IN','IM']);
});

test('both tool entry points reject invalid country before delivery calls or order claims', () => {
  const toolSource = readFileSync(path.join(root, 'src/lib/shop/tools.ts'), 'utf8');
  const delivery = toolSource.slice(toolSource.indexOf('case "delivery_options":'), toolSource.indexOf('case "create_order":'));
  const order = toolSource.slice(toolSource.indexOf('case "create_order":'));
  assert.ok(delivery.indexOf('if (!country) return') >= 0);
  assert.ok(delivery.indexOf('if (!country) return') < delivery.indexOf('await deliveryOptions('));
  assert.ok(order.indexOf('if (!country) return') >= 0);
  assert.ok(order.indexOf('if (!country) return') < order.indexOf('const orderKey'));
  assert.ok(order.indexOf('if (!country) return') < order.indexOf('await createOrder('));
  assert.doesNotMatch(delivery, /\|\| "EE"/);
});
