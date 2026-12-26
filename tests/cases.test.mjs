import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const code = (f) => ts.transpileModule(readFileSync(path.join(root, f), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const m = {};
vm.runInNewContext(code('src/lib/shop/cases.ts'), { exports: m, require: () => ({}), console, Date, Set, Math, Number, JSON });
const plain = (x) => JSON.parse(JSON.stringify(x));
test('swap difference keeps the order discount (#1971)', () => {
  assert.deepEqual(plain(m.swapDifference(35, 33.25, 42)), { discountPercent: 5, newTotal: 39.9, difference: 6.65 });
  assert.equal(m.swapDifference(42, 42, 35).difference, -7);
  assert.equal(m.swapDifference(42, 42, 42).difference, 0);
  assert.equal(m.swapDifference(42, 0, 42), null);
});
test('swap is verified only when swapped and paid', () => {
  const o = (fin, a, b) => ({ displayFinancialStatus: fin, lineItems: { nodes: [{ currentQuantity: a, variant: { legacyResourceId: '1' } }, { currentQuantity: b, variant: { legacyResourceId: '2' } }] } });
  assert.equal(m.swapVerified(o('PAID', 0, 1), '1', '2'), true);
  assert.equal(m.swapVerified(o('PARTIALLY_PAID', 0, 1), '1', '2'), false);
  assert.equal(m.swapVerified(o('PAID', 1, 0), '1', '2'), false);
});
test('shipping closes physical tasks only', () => {
  assert.equal(m.closesWhenShipped('Собрать и отправить заказ #2061'), true);
  assert.equal(m.closesWhenShipped('Уточнить у поставщика срок и сообщить клиентке по заказу #1988, потом отправить'), false);
  assert.equal(m.closesWhenShipped('Клиентка вернёт туфли, заказ #1987, подготовить возврат'), false);
});
test('visit day', () => {
  const c = new Date('2026-12-22T14:35:00Z');
  assert.equal(m.visitDay('придёт в шоурум Tatari 64 в среду 23.12 примерно в 15:00', c), '2026-12-23');
  assert.equal(m.visitDay('придёт в шоурум завтра в 13:00', c), '2026-12-23');
  assert.equal(m.visitDay('хочет сегодня около 19-20 прийти в шоурум', c), '2026-12-22');
  assert.equal(m.visitDay('придёт в шоурум 05.01', c), '2027-01-05');
  assert.equal(m.visitDay('Отправить заказ #2061 до 23.12', c), null);
});
test('the three 22.12 fitting tasks are one matter', () => {
  const t = {};
  const src = readFileSync(path.join(root, 'src/lib/shop/tools.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export function sameTask'), src.indexOf('/** PM 21.12: an addition'));
  vm.runInNewContext(ts.transpileModule(fn, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, { exports: t, Set });
  const a = 'Клиентка из чата (имя не указала) придёт в шоурум Tatari 64 в среду 23.12 примерно в 15:00 мерить туфли для бикини-фитнеса, размер 38: подготовить к примерке GALA-08DM (со стразами), GALA-08 и GALA-08MG, размер 38.';
  const b = 'Анетт (Anett) придёт в шоурум Tatari 64 завтра, в среду 23.12, примерно в 15:00 выбрать туфли для бикини-фитнеса. Подготовить к примерке размер 38: GALA-08DM, GALA-08 и GALA-08MG.';
  assert.equal(t.sameTask(a, b), true);
});
