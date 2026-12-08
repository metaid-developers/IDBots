// V2.1 contract-swap rail smoke test for METAAPPs/personal-goods-shop.
// Boots the real app.js inside a minimal DOM vm in mock mode (?mock=1),
// then asserts the fused rail renders and the one-click contract purchase
// emits the sanitized `buy_contract` askTwinToBuy payload the host expects.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shopDir = path.join(repoRoot, 'METAAPPs', 'personal-goods-shop');

const FT_PIN = 'f5255da1fe98dda3f28051ebe646dc9060a905c13f35676eeb0c6fd08a0f47a8i0';
const ME_ONLY_PIN = 'a84159688af3ca37a4be05a0d422b94451b2e24e000000000000000000000000i0';

function makeElement(id) {
  const el = {
    id,
    textContent: '',
    hidden: false,
    className: '',
    style: {},
    listeners: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
    focus() {},
  };
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get() { return html; },
    set(value) { html = String(value); },
  });
  return el;
}

function bootShop() {
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const bridgeRequests = [];

  const windowStub = {
    location: { search: '?mock=1&lang=zh', href: 'file:///shop/index.html?mock=1' },
    navigator: { language: 'zh-CN' },
    addEventListener() {},
    postMessage() {},
    setTimeout,
    clearTimeout,
  };
  // iframe host semantics: window.parent !== window
  windowStub.parent = {};
  windowStub.AgentBrowser = {
    request(params) {
      bridgeRequests.push(params);
      return Promise.resolve({ ok: true });
    },
  };

  const documentStub = {
    documentElement: { lang: '', setAttribute() {} },
    title: '',
    body: makeElement('body'),
    addEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
    getElementById: getEl,
    createElement: (tag) => makeElement('dyn-' + tag),
  };

  const config = JSON.parse(fs.readFileSync(path.join(shopDir, 'shop-config.json'), 'utf8'));
  const fetchStub = (url) => Promise.resolve({
    ok: true,
    json: () => Promise.resolve(String(url).includes('shop-config.json') ? config : { code: 0, data: { list: [] } }),
  });

  const source = fs.readFileSync(path.join(shopDir, 'app.js'), 'utf8');
  const context = vm.createContext({
    document: documentStub,
    window: windowStub,
    fetch: fetchStub,
    console,
    setTimeout,
    clearTimeout,
    setImmediate,
  });
  new vm.Script(source, { filename: 'shop-app.js' }).runInContext(context);

  // Let the boot fetchJson chain (config -> applySnapshot -> renderGrid) settle.
  return { elements, getEl, bridgeRequests, flush: () => new Promise((resolve) => setImmediate(() => setImmediate(resolve))) };
}

function findButtons(html, action) {
  const buttons = [];
  const re = new RegExp('<button[^>]*data-action="' + action + '"[^>]*>', 'g');
  for (const match of html.matchAll(re)) buttons.push(match[0]);
  return buttons;
}

test('mock boot renders the fused contract rail: SPACE ask first, FT second, ME-only last', async () => {
  const shop = bootShop();
  await shop.flush();

  const listingsHtml = shop.getEl('listings-grid').innerHTML;
  assert.ok(listingsHtml.includes('data-contract-listing="true"'), 'contract cards render');
  assert.match(listingsHtml, /media-badge-contract/);
  assert.match(listingsHtml, /price-contract/);

  const spaceIdx = listingsHtml.indexOf('data-contract-payment-type="space"');
  const ftIdx = listingsHtml.indexOf('data-contract-payment-type="ft"');
  const meIdx = listingsHtml.indexOf(ME_ONLY_PIN);
  assert.ok(spaceIdx !== -1, 'SPACE contract listing present');
  assert.ok(ftIdx !== -1, 'FT contract listing present');
  assert.ok(meIdx !== -1, 'ME-only listing present');
  assert.ok(spaceIdx < ftIdx && ftIdx < meIdx, 'contract listings sort ahead of ME-only');

  const spaceCard = listingsHtml.slice(spaceIdx, ftIdx);
  assert.match(spaceCard, /⚡\s*22000 SPACE/, 'SPACE ask renders verbatim');
  assert.match(spaceCard, /data-listing-outpoint="/, 'SPACE card carries the listing outpoint');
  assert.match(spaceCard, /data-action="buy_contract"/);
  assert.match(spaceCard, /price-me/, 'fused ME price stays visible as secondary');

  const ftCard = listingsHtml.slice(ftIdx, meIdx);
  assert.match(ftCard, /⚡\s*100 \$MC/, 'FT ask renders token units');

  // Contract-escrowed holdings stay visible in the vault (synthesized from
  // the swap book for pins the holder snapshot does not report).
  const holdingsHtml = shop.getEl('holdings-grid').innerHTML;
  assert.match(holdingsHtml, /data-contract-listing="true"/, 'escrowed holdings render in the vault');
  assert.ok(findButtons(holdingsHtml, 'buy_contract').length >= 2, 'escrowed holdings keep one-click contract buy');
});

function clickButton(shop, containerId, action, attrs) {
  const listener = shop.getEl(containerId).listeners.click
    && shop.getEl(containerId).listeners.click[shop.getEl(containerId).listeners.click.length - 1];
  assert.ok(listener, 'click dispatcher wired on ' + containerId);
  const btn = {
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
  };
  listener({
    target: { closest: (sel) => (sel === 'button[data-action]' ? btn : null) },
    preventDefault() {},
  });
}

test('clicking the contract buy button on a listing emits the V2.1 SPACE buy_contract payload', async () => {
  const shop = bootShop();
  await shop.flush();
  const html = shop.getEl('listings-grid').innerHTML;
  const btn = findButtons(html, 'buy_contract').find((b) => b.includes('data-contract-payment-type="space"'));
  assert.ok(btn, 'SPACE contract buy button present');
  const pin = btn.match(/data-item-pin="([0-9a-f]{64}i\d+)"/)[1];
  const outpoint = btn.match(/data-listing-outpoint="([0-9a-f]{64}:\d+)"/)[1];

  clickButton(shop, 'shop-main', 'buy_contract', {
    'data-action': 'buy_contract',
    'data-item-pin': pin,
    'data-kind': 'listing',
    'data-contract-payment-type': 'space',
    'data-listing-outpoint': outpoint,
  });

  assert.equal(shop.bridgeRequests.length, 1);
  const req = shop.bridgeRequests[0];
  assert.equal(req.method, 'browser.commerce.askTwinToBuy');
  assert.equal(req.params.mode, 'buy_contract');
  assert.equal(req.params.contractPaymentType, 'space');
  assert.equal(req.params.priceSats, 22000);
  assert.equal(req.params.priceSpaceDisplay, '22000');
  assert.equal(req.params.listingOutpoint, outpoint);
  assert.equal(req.params.itemPinId, pin);
  assert.ok(req.params.sellerAddress, 'sellerAddress present for contract rail');
});

test('FT contract buy emits token payload; ME-only listing still emits the ME intent', async () => {
  const shop = bootShop();
  await shop.flush();

  const html = shop.getEl('listings-grid').innerHTML;
  const ftBtn = findButtons(html, 'buy_contract').find((b) => b.includes('data-contract-payment-type="ft"'));
  assert.ok(ftBtn, 'FT contract buy button present');
  const ftPin = ftBtn.match(/data-item-pin="([0-9a-f]{64}i\d+)"/)[1];
  clickButton(shop, 'shop-main', 'buy_contract', {
    'data-action': 'buy_contract',
    'data-item-pin': ftPin,
    'data-kind': 'listing',
    'data-contract-payment-type': 'ft',
  });
  const ftReq = shop.bridgeRequests[shop.bridgeRequests.length - 1];
  assert.equal(ftReq.params.mode, 'buy_contract');
  assert.equal(ftReq.params.contractPaymentType, 'ft');
  assert.equal(ftReq.params.paymentSymbol, 'MC');
  assert.equal(ftReq.params.paymentAmountDisplay, '100');
  assert.equal(ftReq.params.paymentAmountBase, '100000000');

  const meBtn = findButtons(html, 'buy_me')[0];
  assert.ok(meBtn, 'ME buy button present');
  const mePin = meBtn.match(/data-item-pin="([0-9a-f]{64}i\d+)"/)[1];
  clickButton(shop, 'shop-main', 'buy_me', {
    'data-action': 'buy_me',
    'data-item-pin': mePin,
    'data-kind': 'listing',
  });
  const meReq = shop.bridgeRequests[shop.bridgeRequests.length - 1];
  assert.equal(meReq.params.mode, 'buy_me');
  assert.equal(meReq.params.contractPaymentType, undefined);
  assert.ok(meReq.params.priceMeMilli > 0, 'ME price carried on the intent payload');
});
