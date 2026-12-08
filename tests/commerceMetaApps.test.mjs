// REQ-E-02 / REQ-E-03 static contract tests for the two commerce MetaApps:
// pure-static packaging discipline (relative paths, no build tooling), C3
// contract alignment (envelope codes, endpoints, param names), hybrid load
// with mock snapshots, dual pricing display (ME points + CNY reference ONLY),
// XSS escaping discipline, and the thermometer's READ-ONLY iron rule.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shopDir = path.join(repoRoot, 'METAAPPs', 'personal-goods-shop');
const thermoDir = path.join(repoRoot, 'METAAPPs', 'goods-market-thermometer');

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const PIN_RE = /^[0-9a-f]{64}i\d+$/;
const GLOBAL_META_ID_RE = /^idq1[a-z0-9]{30,64}$/;

function extractTestableFunction(source, marker) {
  const begin = source.indexOf('/* TESTABLE_EXTRACT_LIST_START */');
  const end = source.indexOf('/* TESTABLE_EXTRACT_LIST_END */');
  if (begin === -1 || end === -1) return null;
  const body = source.slice(begin, end);
  if (!body.includes(marker)) return null;
  return body;
}

function checkAppMd(dir, name, entry) {
  const md = read(dir, 'APP.md');
  assert.match(md, /^---\n[\s\S]*?name: /);
  assert.match(md, new RegExp(`name: ${name}`));
  assert.match(md, new RegExp(`entry: ${entry.replace(/\//g, '\\/')}`));
  assert.match(md, /version: \d+\.\d+\.\d+/);
  assert.match(md, /source-type: bundled-idbots/);
  assert.match(md, /creator-metaid: idbots/);
}

function assertRelativeAssets(html) {
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  for (const ref of refs) {
    assert.ok(!ref.startsWith('/'), `absolute asset path forbidden: ${ref}`);
    assert.ok(!/^https?:/i.test(ref) || ref.startsWith('https://file.metaid.io'), `external asset ref forbidden: ${ref}`);
    assert.ok(!ref.startsWith('//'), `protocol-relative ref forbidden: ${ref}`);
  }
}

test('personal-goods-shop ships APP.md + static assets, relative paths only', () => {
  checkAppMd(shopDir, 'personal-goods-shop', '/personal-goods-shop/index.html');
  for (const file of ['index.html', 'styles.css', 'app.js', 'shop-config.json']) {
    assert.ok(fs.existsSync(path.join(shopDir, file)), `${file} exists`);
  }
  assert.ok(!fs.existsSync(path.join(shopDir, 'package.json')), 'no package.json');
  assert.ok(!fs.existsSync(path.join(shopDir, 'node_modules')), 'no node_modules');
  const html = read(shopDir, 'index.html');
  assert.match(html, /href="\.\/styles\.css"/);
  assert.match(html, /src="\.\/app\.js"/);
  assertRelativeAssets(html);
});

test('goods-market-thermometer ships APP.md + static assets, relative paths only', () => {
  checkAppMd(thermoDir, 'goods-market-thermometer', '/goods-market-thermometer/index.html');
  for (const file of ['index.html', 'styles.css', 'app.js', 'market-config.json']) {
    assert.ok(fs.existsSync(path.join(thermoDir, file)), `${file} exists`);
  }
  assert.ok(!fs.existsSync(path.join(thermoDir, 'package.json')), 'no package.json');
  const html = read(thermoDir, 'index.html');
  assert.match(html, /href="\.\/styles\.css"/);
  assert.match(html, /src="\.\/app\.js"/);
  assertRelativeAssets(html);
});

test('both app.js files parse under node (syntax gate)', () => {
  for (const dir of [shopDir, thermoDir]) {
    execFileSync(process.execPath, ['--check', path.join(dir, 'app.js')], { stdio: 'pipe' });
  }
});

test('shop app.js aligns with Contract C3 endpoints and hybrid loading', () => {
  const js = read(shopDir, 'app.js');
  assert.match(js, /\/api\/mrc721\/market\/listings\?seller=/);
  assert.match(js, /\/api\/mrc721\/address\/item\?globalMetaId=/);
  assert.match(js, /\/api\/bot-homepage\/globalmetaid\/.*\?version=v3/);
  assert.match(js, /\/api\/presence\/globalmetaid\//);
  assert.match(js, /\/api\/mrc721\/ca\/registry/);
  // envelope compatibility: code===0 (market) || code===1 (legacy)
  assert.match(js, /body\.code === 0 \|\| body\.code === 1/);
  // hybrid load: URL param overrides + config + mock snapshot
  assert.match(js, /readUrlParams/);
  assert.match(js, /mockSnapshot/);
  assert.match(js, /shop-config\.json/);
  // presence unknown is not an error
  assert.match(js, /presence-unknown/);
  // dual pricing formatting: milli-ME /1000 and CNY cents /100
  assert.match(js, /amountMilli \/ 1000/);
  assert.match(js, /amountCents \/ 100\)\.toFixed\(2\)/);
  // metafile resolution per agent-browser-metaapp.md §8
  assert.match(js, /metafile-indexer\/api\/v1\/files\/accelerate\/content\//);
  // bridge usage: intent methods + no-arg private chat compose
  assert.match(js, /browser\.commerce\.askTwinToBuy/);
  assert.match(js, /browser\.social\.addFriendPrompt/);
  assert.match(js, /browser\.commerce\.openPromoPack/);
  assert.match(js, /browser\.privateChat\.compose/);
  // external-browser degradation
  assert.match(js, /window\.parent !== window/);
  // XSS discipline
  assert.ok((js.match(/escapeHtml\(/g) || []).length >= 15, 'escapeHtml used for interpolations');
});

test('shop display layer pricing policy: on-chain SPACE contract ask allowed, no other coins', () => {
  // V1 rule ("zero crypto denominations") was superseded by the V2.1 on-chain
  // contract swap rail: the ask is locked in SPACE (or an MVC FT) by the smart
  // contract itself, so the shop must render it verbatim. Other coins stay banned.
  for (const file of ['app.js', 'index.html', 'styles.css', 'shop-config.json']) {
    const text = read(shopDir, file);
    assert.doesNotMatch(text, /\bBTC\b/);
    assert.doesNotMatch(text, /\bSatoshi\b/);
  }
  // contract ask rendering exists and is driven by contract fields
  const js = read(shopDir, 'app.js');
  assert.match(js, /formatContractAsk/);
  assert.match(js, /price-contract/);
  assert.match(js, /escrowedInContract/);
});

test('shop contract swap rail: listings endpoint, buy_contract intent, fused holdings', () => {
  const js = read(shopDir, 'app.js');
  // contract listings come from the mrc721 contract book, active only
  assert.match(js, /\/api\/mrc721\/contract\/listings\?seller=/);
  assert.match(js, /active=true/);
  // one-click contract purchase carries the sanitized V2.1 payload
  assert.match(js, /payload\.mode = 'buy_contract'/);
  assert.match(js, /payload\.contractPaymentType = contract\.paymentType/);
  assert.match(js, /payload\.listingOutpoint = contract\.listingOutpoint/);
  assert.match(js, /payload\.priceSats = contract\.totalPriceSats/);
  assert.match(js, /payload\.paymentAmountBase = contract\.totalTokenAmount/);
  // contract entries normalize through the sanitizer before render
  assert.match(js, /normalizeContractTarget/);
  assert.match(js, /normalizeContractListing/);
  // contract-locked holdings stay visible in the vault and get synthesized
  // into it when the holder endpoint does not report them
  assert.match(js, /pins the holder endpoint no longer returns are synthesized back/);
  // styles carry the contract badge + price classes
  const css = read(shopDir, 'styles.css');
  assert.match(css, /\.media-badge-contract/);
  assert.match(css, /\.price-contract/);
  // mock snapshot demos both rails
  const snap = JSON.parse(read(shopDir, 'shop-config.json')).mockSnapshot;
  const contractListings = snap.listings.filter((l) => l.contract);
  assert.ok(contractListings.length >= 2, 'mock snapshot includes contract listings');
  for (const cl of contractListings) {
    assert.ok(['space', 'ft'].includes(cl.contract.paymentType));
    assert.match(cl.contract.listingOutpoint, /^[0-9a-f]{64}:\d+$/);
    assert.match(cl.contract.sellerAddress, /^[0-9a-zA-Z]{25,50}$/);
    if (cl.contract.paymentType === 'space') {
      assert.ok(/^[0-9]+$/.test(cl.contract.totalPriceSats), 'space ask total in sats');
    } else {
      assert.match(cl.contract.tokenCodeHash, /^[0-9a-f]{40}$/);
      assert.match(cl.contract.tokenId, /^[0-9a-f]{40}([0-9a-f]{24})?$/);
      assert.ok(/^[0-9]+$/.test(cl.contract.totalTokenAmount));
      assert.ok(typeof cl.contract.tokenSymbol === 'string' && cl.contract.tokenSymbol.length > 0);
    }
  }
});

test('thermometer is 100% read-only: zero matching/order/payment actions', () => {
  const files = ['app.js', 'index.html', 'styles.css', 'market-config.json'];
  const all = files.map((file) => read(thermoDir, file)).join('\n');
  // no commerce bridge or buy/payment calls anywhere
  assert.doesNotMatch(all, /askTwinToBuy/);
  assert.doesNotMatch(all, /mrc721\.buy/);
  assert.doesNotMatch(all, /nft\.buy/);
  assert.doesNotMatch(all, /goods_buy_with_me/);
  assert.doesNotMatch(all, /me_charge|meCharge/);
  assert.doesNotMatch(all, /nft-escrow\/orders[^/]*POST|POST .*nft-escrow/);
  assert.doesNotMatch(all, /agent-browser:request/); // navigation helper only
  assert.doesNotMatch(all, /metaid\.pin\.write|paylike|paycomment|simplebuzz|simplenote|simplemsg/);
  // buy-style buttons must not exist in the DOM either
  assert.doesNotMatch(all, /购买|下单|付款|锁仓|锁积分/);
  // the only outbound navigation is "visit the seller's shop / profile"
  assert.match(all, /visitShop/);
  assert.match(all, /metaapp:\/\//);
  assert.match(all, /metaid:\/\//);
});

test('thermometer aligns with Contract C3 endpoint signatures', () => {
  const js = read(thermoDir, 'app.js');
  assert.match(js, /\/api\/mrc721\/market\/collections\?caOnly=true/);
  assert.match(js, /\/api\/mrc721\/market\/listings\?collectionPinId=/);
  assert.match(js, /\/api\/mrc721\/market\/trades\?collectionPinId=/);
  assert.match(js, /\/api\/mrc721\/collection\/holders\?pinId=/);
  assert.match(js, /body\.code === 0 \|\| body\.code === 1/);
  // price-ascending sort happens client-side per prices.me.amountMilli
  assert.match(js, /amountMilli[^\n]*Infinity/);
  // trades distinguish verified sources
  assert.match(js, /abs_escrow/);
  assert.match(js, /chain_offer/);
  assert.match(js, /escrow_bot/);
  // holders expose metaid:// profile entry
  assert.match(js, /renderDrawerHolders/);
  // mock snapshot fallback
  assert.match(js, /mockSnapshot/);
});

test('mock snapshots are structurally valid against Contract C3', () => {
  const shopConfig = JSON.parse(read(shopDir, 'shop-config.json'));
  assert.ok(GLOBAL_META_ID_RE.test(shopConfig.ownerGlobalMetaId), 'owner globalMetaId valid');
  assert.ok(typeof shopConfig.shopName === 'string' && shopConfig.shopName.length > 0);
  assert.ok(Array.isArray(shopConfig.featuredItemPinIds));
  for (const pin of shopConfig.featuredItemPinIds) assert.match(pin, PIN_RE);
  const snap = shopConfig.mockSnapshot;
  assert.ok(GLOBAL_META_ID_RE.test(snap.owner.globalMetaId));
  for (const listing of snap.listings) {
    assert.match(listing.itemPinId, PIN_RE);
    assert.ok('caVerified' in listing);
    assert.equal(typeof listing.autoFulfillMe, 'boolean');
    if (listing.contract) {
      // V2.1 contract rail: ask lives on the on-chain contract, ME/CNY prices optional
      assert.ok(['space', 'ft'].includes(listing.contract.paymentType));
    } else {
      assert.equal(typeof listing.prices.me.amountMilli, 'number');
      assert.equal(listing.prices.fiat.currency, 'CNY');
      assert.equal(typeof listing.prices.fiat.amountCents, 'number');
    }
  }
  for (const holding of snap.holdings) assert.match(holding.itemPinId, PIN_RE);

  const marketConfig = JSON.parse(read(thermoDir, 'market-config.json'));
  const msnap = marketConfig.mockSnapshot;
  for (const collection of msnap.collections) {
    assert.match(collection.collectionPinId, PIN_RE);
    assert.equal(typeof collection.floorPriceMeMilli, 'number');
    assert.equal(typeof collection.medianPriceMeMilli, 'number');
    assert.equal(typeof collection.floorPriceCnyCents, 'number');
    assert.equal(typeof collection.listedCount, 'number');
    assert.ok('burnedCount' in collection);
    assert.ok(collection.tradeStats && typeof collection.tradeStats.trades24h === 'number');
  }
  for (const listing of msnap.listings) assert.match(listing.itemPinId, PIN_RE);
  for (const trade of msnap.trades) {
    assert.match(trade.txId, /^[0-9a-f]{64}$/);
    assert.ok(['abs_escrow', 'chain_offer', 'escrow_bot'].includes(trade.verifiedSource));
  }
  for (const holder of msnap.holders) assert.ok(GLOBAL_META_ID_RE.test(holder.globalMetaId));
});

test('market pagination envelopes: extractListData accepts paginated {list,total,cursor} AND legacy bare arrays', () => {
  const envelopeOk = (body) => Boolean(body) && (body.code === 0 || body.code === 1) && body.data !== undefined;
  const cases = [
    { dir: shopDir, file: 'app.js' },
    { dir: thermoDir, file: 'app.js' },
  ];
  for (const { dir, file } of cases) {
    const js = read(dir, file);
    const fnSource = extractTestableFunction(js, 'function extractListData');
    assert.ok(fnSource, file + ': TESTABLE_EXTRACT_LIST block with extractListData found');
    const factory = new Function('envelopeOk', fnSource + '\nreturn extractListData;');
    const extractListData = factory(envelopeOk);

    // REAL metaso-p2p shape (mrc721/market.go: respondMarketOK + gin.H{list,total,cursor})
    const paginated = { code: 0, message: 'success', data: { list: [{ itemPinId: 'a' }], total: 1, cursor: '1' } };
    assert.deepEqual(extractListData(paginated), [{ itemPinId: 'a' }], file + ': paginated data.list extracted');
    const bare = { code: 1, message: 'ok', data: [{ itemPinId: 'b' }] };
    assert.deepEqual(extractListData(bare), [{ itemPinId: 'b' }], file + ': legacy bare array extracted');
    assert.equal(extractListData({ code: 0, data: { total: 3 } }), null, file + ': data without list rejected');
    assert.equal(extractListData({ code: 0 }), null, file + ': missing data rejected');
    assert.equal(extractListData(null), null, file + ': null body rejected');
    assert.equal(extractListData({ code: 50000, message: 'x', data: [] }), null, file + ': error envelope rejected');
  }
  assert.match(read(shopDir, 'app.js'), /extractListData\(body\)/);
  const thermo = read(thermoDir, 'app.js');
  // 1 definition line + 3 call sites (collections / drawer listings / drawer trades)
  assert.equal((thermo.match(/extractListData\(body\)/g) || []).length, 4, 'thermometer routes all 3 fetches through extractListData');
});

test('shop askTwin passes sellerAddress, tokenIndex and shopMetaAppPinId for WS-D one-step escrow', () => {
  const js = read(shopDir, 'app.js');
  // V2.1: contract listings prefer the on-chain contract's sellerAddress,
  // falling back to the ME-listing seller address
  assert.match(js, /sellerAddress: \(contract && contract\.sellerAddress\) \|\| \(seller\.address && typeof seller\.address === 'string' \? seller\.address : undefined\)/);
  assert.match(js, /tokenIndex: item\.itemNumber != null \? String\(item\.itemNumber\) : \(item\.tokenIndex != null \? String\(item\.tokenIndex\) : undefined\)/);
  assert.match(js, /shopMetaAppPinId: isValidPinId\(item\.shopMetaAppPinId\) \? String\(item\.shopMetaAppPinId\)\.toLowerCase\(\) : undefined/);
});
