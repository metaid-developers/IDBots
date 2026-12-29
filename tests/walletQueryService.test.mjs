import assert from 'node:assert/strict';
import test from 'node:test';
import Module from 'node:module';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function resolveCompiled(rel) {
  const candidates = [`../dist-electron/main/${rel}`, `../dist-electron/main/${rel}`];
  for (const candidate of candidates) {
    try {
      return require.resolve(candidate);
    } catch {
      // try next compile output layout
    }
  }
  return require.resolve(candidates[0]);
}


function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body;
    },
  };
}

// walletQueryService only depends on freshFetch (no Electron), but keep the
// electron stub for robustness across import-chain changes.
function loadWalletQueryService() {
  const originalLoad = Module._load;
  Module._load = function patchedModuleLoad(request, parent, isMain) {
    if (request === 'electron') {
      return { app: { getPath: () => '/tmp', getAppPath: () => process.cwd() } };
    }
    return originalLoad(request, parent, isMain);
  };
  try {
    const path = resolveCompiled('services/walletQueryService.js');
    delete require.cache[path];
    return require(path);
  } finally {
    Module._load = originalLoad;
  }
}

function createMetabotStore() {
  return {
    getMetabotById(id) {
      if (id !== 1 && id !== 2) return null;
      return {
        id,
        name: id === 1 ? 'Twin' : 'Worker',
        mvc_address: `1MvcAddr${id}`,
        btc_address: `1BtcAddr${id}`,
        doge_address: `DogeAddr${id}`,
        public_key: 'pk',
      };
    },
  };
}

test('mvc truth layer: headline from balance-info (Metalet parity), cross-checked against the utxo walk', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  const seenUrls = [];
  global.fetch = async (url) => {
    const href = String(url);
    seenUrls.push(href);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { address: '1MvcAddr1', confirmed: 125, unconfirmed: 50, utxoCount: 3 } });
    }
    if (!href.includes('/wallet-api/v4/mvc/address/utxo-list')) {
      throw new Error(`unexpected fetch: ${href}`);
    }
    if (!href.includes('flag=')) {
      return jsonResponse({
        code: 0,
        data: {
          list: [
            { txid: 'a', outIndex: 0, value: 100, height: 100, flag: 'page-2' },
            { txid: 'b', outIndex: 1, value: 50, height: -1, flag: 'page-2' },
          ],
        },
      });
    }
    return jsonResponse({
      code: 0,
      data: {
        list: [
          { txid: 'c', outIndex: 0, value: 25, height: 200 },
        ],
      },
    });
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.confirmed_sats, 125, 'headline confirmed comes from the balance endpoint');
    assert.equal(snapshot.unconfirmed_sats, 50);
    assert.equal(snapshot.total_sats, 175);
    assert.equal(snapshot.utxo_count, 3, 'utxo_count is the listed row count');
    assert.equal(snapshot.unit, 'SPACE');
    assert.equal(snapshot.mvc_truth.verdict, 'ok');
    assert.equal(snapshot.mvc_truth.index_utxo_count, 3);
    assert.equal(snapshot.mvc_truth.utxo_listed_sum_sats, 175);
    assert.ok(seenUrls.some((u) => u.includes('/mvc/address/balance-info')), 'the balance endpoint is read');
    assert.ok(seenUrls.some((u) => u.includes('flag=page-2')), 'the utxo walk still paginates');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: dust-filtered list (2026-11-23 live repro) reconciles as ok with dust attribution', async () => {
  // Live reproduction (Twin wallet 1GrqX7…5Za): balance-info says
  // confirmed=691,503,316 utxoCount=16,943 while the list returns ONE row
  // (691,460,179) — 16,942 list-filtered sub-600-sat rows (pin carriers)
  // worth 43,137 sats. The naive per-row tolerance flagged this as a source
  // disagreement and the 10-tx probe could never arbitrate a 10k-tx wallet.
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  const seenUrls = [];
  global.fetch = async (url) => {
    const href = String(url);
    seenUrls.push(href);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 691_503_316, unconfirmed: 0, utxoCount: 16_943 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'big', outIndex: 2, value: 691_460_179, height: 10 }] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.total_sats, 691_503_316, 'headline stays on the Metalet-parity aggregate');
    assert.equal(snapshot.mvc_truth.verdict, 'ok', 'dust accumulation reconciles — no degraded verdict');
    assert.equal(snapshot.mvc_truth.dust_missing_utxos, 16_942);
    assert.equal(snapshot.mvc_truth.dust_locked_sats_estimate, 43_137);
    assert.ok(!seenUrls.some((u) => u.includes('/mvc/address/tx-list')), 'no history probe runs for an attributed gap');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: the 2026-11-20 carrier-only gap reconciles (31 missing rows, 31 sats)', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 8_169_543, unconfirmed: 0, utxoCount: 32 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'spendable', outIndex: 0, value: 8_169_512, height: 100 }] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.mvc_truth.verdict, 'ok');
    assert.equal(snapshot.mvc_truth.dust_missing_utxos, 31);
    assert.equal(snapshot.mvc_truth.dust_locked_sats_estimate, 31);
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: an index/list disagreement reports the node-validated list and never walks history', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  let txListPages = 0;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 550_000_000, unconfirmed: 0, utxoCount: 63 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'spendable', outIndex: 0, value: 8_169_512, height: 100 }] } });
    }
    if (href.includes('/mvc/address/tx-list')) {
      txListPages += 1;
      return jsonResponse({ code: 0, data: { total: 999_999, list: [] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.mvc_truth.verdict, 'degraded', 'a 542M-class row loss overshoots the dust allowance');
    assert.match(snapshot.mvc_truth.reason, /beyond the dust allowance/);
    assert.match(snapshot.mvc_truth.reason, /node-validated UTXO list/);
    assert.match(snapshot.mvc_truth.reason, /over-reports by 541830488 sats/);
    assert.equal(snapshot.total_sats, 8_169_512, 'the headline is the node-validated list, not the index aggregate');
    assert.equal(snapshot.mvc_truth.index_total_sats, 550_000_000, 'the suspect index figure stays on the cross-check line');
    assert.equal(snapshot.mvc_truth.utxo_listed_sum_sats, 8_169_512);
    assert.equal(txListPages, 0, 'the history walk is no longer a disagreement arbiter');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: degraded fallback when the balance endpoint is down', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  let balanceInfoCalls = 0;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      balanceInfoCalls += 1;
      return new Response('404 page not found', { status: 404 });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'a', outIndex: 0, value: 175, height: 100 }] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.total_sats, 175, 'figures fall back to the utxo walk');
    assert.equal(snapshot.mvc_truth.verdict, 'degraded');
    assert.match(snapshot.mvc_truth.reason, /balance endpoint unavailable/);
    assert.match(snapshot.mvc_truth.guidance, /Do NOT report this wallet as spent-out/);
    assert.equal(balanceInfoCalls, 1, 'a 4xx is a contract answer and is never retried');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: empty-wallet reading with history escalates and degrades', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 0, unconfirmed: 0, utxoCount: 0 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [] } });
    }
    if (href.includes('/mvc/address/tx-list')) {
      // One page, churn-only net (income == outcome): the probe reads
      // serverTotal > 0 → the index may be under-reporting even though the
      // history sum agrees the wallet nets to zero.
      return jsonResponse({ code: 0, data: { total: 500, list: [{ txid: 'a'.repeat(64), income: 1000, outcome: 1000, height: 100, flag: '2' }] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.mvc_truth.verdict, 'degraded');
    assert.match(snapshot.mvc_truth.reason, /empty wallet but the address has transaction history/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: genuine zero when history is also empty', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 0, unconfirmed: 0, utxoCount: 0 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [] } });
    }
    if (href.includes('/mvc/address/tx-list')) {
      return jsonResponse({ code: 0, data: { total: 0, list: [] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.total_sats, 0);
    assert.equal(snapshot.mvc_truth.verdict, 'ok', 'a wallet with no history at all is genuinely empty');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: deep verification flags a history divergence without moving the headline', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 8169543, unconfirmed: 0, utxoCount: 32 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'a', outIndex: 0, value: 8169543, height: 100 }] } });
    }
    if (href.includes('/mvc/address/tx-list')) {
      if (!href.includes('flag=')) {
        const rows = Array.from({ length: 10 }, (_, i) => ({
          txid: `${String(i).padStart(2, '0')}${'a'.repeat(62)}`,
          income: 55_000_000,
          outcome: 0,
          height: 100,
          flag: 'page-2',
        }));
        return jsonResponse({ code: 0, data: { total: 20, list: rows } });
      }
      return jsonResponse({ code: 0, data: { total: 20, list: [] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1', { deep: true });
    assert.equal(snapshot.total_sats, 8_169_543, 'the history sum never moves the headline');
    assert.equal(snapshot.mvc_truth.verdict, 'degraded');
    assert.match(snapshot.mvc_truth.reason, /disagrees with the reported figures/);
    assert.match(snapshot.mvc_truth.reason, /cannot arbitrate/);
    assert.equal(snapshot.mvc_truth.history_complete, true);
    assert.equal(snapshot.mvc_truth.history_total_sats, 550_000_000, 'a complete non-negative history sum is still reported');
    assert.equal(snapshot.mvc_truth.index_total_sats, 8_169_543, 'the index view is preserved for the cross-check line');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: deep on an oversized history reports the bound instead of verifying', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  let page = 0;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 1000, unconfirmed: 0, utxoCount: 1 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'a', outIndex: 0, value: 1000, height: 100 }] } });
    }
    if (href.includes('/mvc/address/tx-list')) {
      page += 1;
      const rows = Array.from({ length: 10 }, (_, i) => ({
        txid: `${String(page % 100).padStart(2, '0')}${String(i).padStart(2, '0')}${'b'.repeat(60)}`,
        income: 10,
        outcome: 10,
        height: 100,
        flag: `p${page + 1}`,
      }));
      return jsonResponse({ code: 0, data: { total: 999999, list: rows } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1', { deep: true });
    assert.equal(snapshot.mvc_truth.verdict, 'degraded');
    assert.match(snapshot.mvc_truth.reason, /could not be fully verified from history/);
    assert.equal(snapshot.mvc_truth.history_complete, false);
    assert.equal(snapshot.total_sats, 1000, 'the headline stays on the index view when history is unverified');
    assert.ok(page > 1, 'the walk actually paged');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: both endpoints failing throws the aggregate error', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async () => new Response('503 service unavailable', { status: 503 });
  try {
    await assert.rejects(
      () => getWalletBalanceSnapshot('mvc', '1MvcAddr1'),
      /mvc balance unavailable: balance-info .+ utxo-list /,
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('btc v3 utxo list: confirmed boolean splits the sum', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (!href.includes('/wallet-api/v3/address/btc-utxo')) {
      throw new Error(`unexpected fetch: ${href}`);
    }
    assert.ok(href.includes('unconfirmed=1'));
    return jsonResponse({
      code: 0,
      data: [
        { txId: 't1', outputIndex: 0, satoshis: 700, confirmed: true },
        { txId: 't2', outputIndex: 1, value: 300, confirmed: false },
      ],
    });
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('btc', '1BtcAddr1');
    assert.equal(snapshot.confirmed_sats, 700);
    assert.equal(snapshot.unconfirmed_sats, 300);
    assert.equal(snapshot.total_sats, 1000);
    assert.equal(snapshot.unit, 'BTC');
  } finally {
    global.fetch = originalFetch;
  }
});

test('provider error code surfaces as a thrown error', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async () => jsonResponse({ code: 1001, message: 'rate limited' });
  try {
    await assert.rejects(
      () => getWalletBalanceSnapshot('doge', 'DogeAddr1'),
      /rate limited/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('getMetabotWalletBalances batches bots and isolates per-chain errors', async () => {
  const { getMetabotWalletBalances } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 5, unconfirmed: 0, utxoCount: 1 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'x', outIndex: 0, value: 5, height: 9 }] } });
    }
    if (href.includes('/doge/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [] } });
    }
    if (href.includes('/btc/address/btc-utxo')) {
      return jsonResponse({ code: 0, data: [] });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const result = await getMetabotWalletBalances(createMetabotStore(), { metabotIds: [1, 2], chains: ['mvc', 'doge'] });
    assert.equal(result.entries.length, 2);
    assert.ok(result.queried_at);
    for (const entry of result.entries) {
      assert.equal(entry.balances.mvc.total_sats, 5);
      assert.equal(entry.balances.doge.total_sats, 0);
      assert.equal(entry.balances.btc, undefined);
    }
    await assert.rejects(
      () => getMetabotWalletBalances(createMetabotStore(), { metabotIds: [3] }),
      /MetaBot not found: 3/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('appendMvcBalanceHint enriches balance errors only', async () => {
  const { appendMvcBalanceHint } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 1200, unconfirmed: 0, utxoCount: 1 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({
        code: 0,
        data: { list: [{ txid: 'x', outIndex: 0, value: 1200, height: 5 }] },
      });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const untouched = await appendMvcBalanceHint(createMetabotStore(), 1, 'some other failure');
    assert.equal(untouched, 'some other failure');

    const enriched = await appendMvcBalanceHint(createMetabotStore(), 1, 'not enough balance', {
      needSats: 6000,
      needIsEstimate: true,
    });
    assert.match(enriched, /^not enough balance \[/);
    assert.match(enriched, /insufficient balance: have 1200 sats \(0\.00001200 SPACE\)/);
    assert.match(enriched, /need ~6000 sats/);
    assert.match(enriched, /confirmed 1200 sats \/ unconfirmed 0 sats at 1MvcAddr1/);
    assert.doesNotMatch(enriched, /DEGRADED/, 'a healthy read carries no degraded warning');

    // Broken balance endpoint: the hint must warn instead of implying an
    // empty wallet (2026-11-20: bots claimed "funds are gone" on this read).
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes('/mvc/address/balance-info')) {
        return new Response('404 page not found', { status: 404 });
      }
      if (href.includes('/mvc/address/utxo-list')) {
        return jsonResponse({ code: 0, data: { list: [{ txid: 'x', outIndex: 0, value: 1200, height: 5 }] } });
      }
      throw new Error(`unexpected fetch: ${href}`);
    };
    const degraded = await appendMvcBalanceHint(createMetabotStore(), 1, 'no utxo available for spend');
    assert.match(degraded, /WARNING the balance read is DEGRADED/);
    assert.match(degraded, /may NOT actually be empty/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('withMvcBalanceHint rethrows the SAME error with data preserved, mvc only', async () => {
  const { withMvcBalanceHint } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 42, unconfirmed: 0, utxoCount: 1 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'x', outIndex: 0, value: 42, height: 5 }] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  const estimate = () => 1234;
  try {
    // Non-mvc network passes through untouched (no balance fetch).
    const dogeError = new Error('not enough balance');
    await assert.rejects(
      () => withMvcBalanceHint(createMetabotStore(), 1, 'doge', () => Promise.reject(dogeError), { estimateNeedSats: estimate }),
      (error) => error === dogeError && error.message === 'not enough balance',
    );

    // Non-balance error passes through untouched.
    const otherError = new Error('network down');
    await assert.rejects(
      () => withMvcBalanceHint(createMetabotStore(), 1, 'mvc', () => Promise.reject(otherError)),
      (error) => error === otherError && error.message === 'network down',
    );

    // Balance error on mvc: same error object, enriched message, data kept.
    const boom = Object.assign(new Error('not enough balance'), { data: { feeAssist: { reason: 'x' } } });
    await assert.rejects(
      () => withMvcBalanceHint(createMetabotStore(), 1, undefined, () => Promise.reject(boom), { estimateNeedSats: estimate }),
      (error) => {
        assert.equal(error, boom);
        assert.equal(error.data.feeAssist.reason, 'x');
        assert.match(error.message, /insufficient balance: have 42 sats/);
        assert.match(error.message, /need ~1234 sats/);
        return true;
      },
    );

    // Success path returns the value.
    const value = await withMvcBalanceHint(createMetabotStore(), 1, 'mvc', () => Promise.resolve('ok'));
    assert.equal(value, 'ok');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: negative unconfirmed delta (mempool spend) reconciles with utxo-list instead of clamping to 0', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  const seenUrls = [];
  global.fetch = async (url) => {
    const href = String(url);
    seenUrls.push(href);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({
        code: 0,
        data: { confirmed: 206_640_467, unconfirmed: -111_501_031, utxoCount: 5 },
      });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({
        code: 0,
        data: {
          list: [
            { txid: 'a'.repeat(64), outIndex: 0, value: 95_139_436, height: 100 },
          ],
        },
      });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.total_sats, 95_139_436, 'net balance includes negative unconfirmed spend');
    assert.equal(snapshot.confirmed_sats, 206_640_467);
    assert.equal(snapshot.unconfirmed_sats, -111_501_031);
    assert.equal(snapshot.mvc_truth.verdict, 'ok', 'pending mempool spend must not trigger false degraded verdict');
    assert.equal(snapshot.mvc_truth.index_total_sats, 95_139_436);
    assert.ok(!seenUrls.some((u) => u.includes('/mvc/address/tx-list')), 'no history walk runs when net index matches list');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: utxo-list stops on terminal flag "0" / repeated flag and deduplicates outpoints', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  let utxoPages = 0;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 1500, unconfirmed: 0, utxoCount: 2 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      utxoPages += 1;
      if (!href.includes('flag=')) {
        return jsonResponse({
          code: 0,
          data: {
            list: [
              { txid: '1'.repeat(64), outIndex: 0, value: 1000, height: 100, flag: 'cur-1' },
            ],
          },
        });
      }
      return jsonResponse({
        code: 0,
        data: {
          list: [
            { txid: '1'.repeat(64), outIndex: 0, value: 1000, height: 100, flag: 'cur-1' },
            { txid: '2'.repeat(64), outIndex: 1, value: 500, height: 100, flag: '0' },
          ],
        },
      });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(utxoPages, 2, 'pagination stops at terminal flag "0" without looping');
    assert.equal(snapshot.utxo_count, 2, 'duplicate outpoint across pages is counted once');
    assert.equal(snapshot.mvc_truth.utxo_listed_sum_sats, 1500);
    assert.equal(snapshot.mvc_truth.verdict, 'ok');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: the 2026-12-08 phantom-balance repro reports the list sum and never reports ok', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  let txListCalls = 0;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      // The live indexer answer for 1ETKK8KTo9toxqv5CEiyRDNhBdSxwXRffH: four
      // already-spent outputs are still counted as income.
      return jsonResponse({ code: 0, data: { confirmed: 206_549_822, unconfirmed: 0, utxoCount: 1668 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      // The node-validated list for the same address: 2 rows, 95,048,697 sats.
      return jsonResponse({
        code: 0,
        data: {
          list: [
            { txid: 'a'.repeat(64), outIndex: 0, value: 47_524_349, height: 900_000 },
            { txid: 'b'.repeat(64), outIndex: 1, value: 47_524_348, height: 900_001 },
          ],
        },
      });
    }
    if (href.includes('/mvc/address/tx-list')) {
      txListCalls += 1;
      return new Response('503 service unavailable', { status: 503 });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(snapshot.mvc_truth.verdict, 'degraded');
    assert.match(snapshot.mvc_truth.reason, /beyond the dust allowance/);
    assert.match(snapshot.mvc_truth.reason, /node-validated UTXO list/);
    assert.equal(snapshot.total_sats, 95_048_697, 'the spendable list sum is reported, never the phantom index aggregate');
    assert.equal(snapshot.mvc_truth.index_total_sats, 206_549_822, 'the phantom index figure is preserved as suspect');
    assert.equal(snapshot.mvc_truth.utxo_listed_sum_sats, 95_048_697);
    assert.equal(txListCalls, 0, 'a disagreement no longer triggers the history walk');
    assert.match(snapshot.mvc_truth.guidance, /must NOT be treated as spendable/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: a negative history net degrades without exposing a negative history sum', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      return jsonResponse({ code: 0, data: { confirmed: 95_048_697, unconfirmed: 0, utxoCount: 1 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'a'.repeat(64), outIndex: 0, value: 95_048_697, height: 900_000 }] } });
    }
    if (href.includes('/mvc/address/tx-list')) {
      // The index books a spend with no matching income row, so
      // Σ(income − outcome) comes out negative — impossible on chain.
      return jsonResponse({
        code: 0,
        data: {
          total: 1,
          list: [{ txid: 'c'.repeat(64), income: 0, outcome: 27_461_332, height: 900_002, flag: '0' }],
        },
      });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1', { deep: true });
    assert.equal(snapshot.mvc_truth.verdict, 'degraded');
    assert.match(snapshot.mvc_truth.reason, /nets negative/);
    assert.equal(snapshot.mvc_truth.history_total_sats, undefined, 'a negative history net is never exposed as a number');
    assert.equal(snapshot.mvc_truth.history_complete, true);
    assert.equal(snapshot.mvc_truth.history_tx_count, 1);
    assert.equal(snapshot.total_sats, 95_048_697, 'the headline is untouched');
  } finally {
    global.fetch = originalFetch;
  }
});

test('mvc truth layer: a transient 5xx is retried before the read is abandoned', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  let balanceInfoCalls = 0;
  global.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/mvc/address/balance-info')) {
      balanceInfoCalls += 1;
      if (balanceInfoCalls < 3) return new Response('503 service unavailable', { status: 503 });
      return jsonResponse({ code: 0, data: { confirmed: 1200, unconfirmed: 0, utxoCount: 1 } });
    }
    if (href.includes('/mvc/address/utxo-list')) {
      return jsonResponse({ code: 0, data: { list: [{ txid: 'a'.repeat(64), outIndex: 0, value: 1200, height: 5 }] } });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('mvc', '1MvcAddr1');
    assert.equal(balanceInfoCalls, 3, 'the 5xx is retried up to the attempt bound');
    assert.equal(snapshot.total_sats, 1200);
    assert.equal(snapshot.mvc_truth.verdict, 'ok');
  } finally {
    global.fetch = originalFetch;
  }
});


// ============= BUG-1: same-key BTC form merge (P2PKH <-> P2WPKH) =============

// Lyra's real stranded pair (evidence: idbots-mobile-bug-lyra-20261225.md).
// Identity idq1fwa34lr44ydk8g7ttcz8eefeqyxqrrnapamu0y pays out to BOTH forms
// of the same key; the 52,000-sat UTXO f8ca6673…e274:3 sits on the SegWit
// form while the pre-BUG-1 balance read only queried the legacy form and
// reported 0.
const LYRA_LEGACY = '17uRphZoomjP1qDXZLdJeTj2BkBFrPasnk';
const LYRA_SEGWIT = 'bc1qfwa34lr44ydk8g7ttcz8eefeqyxqrrnaftat2x';
const LYRA_STRANDED_UTXO = {
  txId: 'f8ca6673c92e7674efd5c20e481b68456a6742741e8a15cfcf4d479b834ee274',
  outputIndex: 3,
  satoshis: 52000,
  confirmed: true,
};

function loadGlobalMetaid() {
  const path = resolveCompiled('services/globalMetaid.js');
  delete require.cache[path];
  return require(path);
}

function addressFromBtcUtxoUrl(href) {
  return decodeURIComponent(href.split('address=')[1].split('&')[0]);
}

function mockLyraBtcFetch({ failSegwit = false, failLegacy = false } = {}) {
  const originalFetch = global.fetch;
  const fetchedAddresses = [];
  global.fetch = async (url) => {
    const href = String(url);
    if (!href.includes('/wallet-api/v3/address/btc-utxo')) {
      throw new Error(`unexpected fetch: ${href}`);
    }
    const address = addressFromBtcUtxoUrl(href);
    fetchedAddresses.push(address);
    if (address === LYRA_SEGWIT) {
      if (failSegwit) throw new Error('segwit leg index down');
      return jsonResponse({ code: 0, data: [LYRA_STRANDED_UTXO] });
    }
    if (address === LYRA_LEGACY) {
      if (failLegacy) throw new Error('rate limited');
      return jsonResponse({ code: 0, data: [] });
    }
    throw new Error(`unexpected fetch address: ${address}`);
  };
  return {
    fetchedAddresses,
    restore() {
      global.fetch = originalFetch;
    },
  };
}

test('btcSameKeyAddressForms derives the Lyra same-key pair both ways', () => {
  const { btcSameKeyAddressForms } = loadGlobalMetaid();
  assert.deepEqual(
    btcSameKeyAddressForms(LYRA_SEGWIT),
    { address: LYRA_SEGWIT, segwit: LYRA_SEGWIT, legacy: LYRA_LEGACY },
  );
  assert.deepEqual(
    btcSameKeyAddressForms(LYRA_LEGACY),
    { address: LYRA_LEGACY, legacy: LYRA_LEGACY, segwit: LYRA_SEGWIT },
  );
  assert.equal(btcSameKeyAddressForms('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy'), null, 'P2SH script hash has no same-key form');
  assert.equal(btcSameKeyAddressForms('1BtcAddr1'), null, 'invalid address has no counterpart');
  assert.equal(btcSameKeyAddressForms(''), null);
  assert.equal(btcSameKeyAddressForms(null), null);
});

test('BUG-1: btc balance merges the same-key SegWit form (the 52,000 stranded sats become visible)', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const mock = mockLyraBtcFetch();
  try {
    const snapshot = await getWalletBalanceSnapshot('btc', LYRA_LEGACY);
    assert.equal(snapshot.total_sats, 52000, 'pre-BUG-1 this read reported 0');
    assert.equal(snapshot.confirmed_sats, 52000);
    assert.equal(snapshot.unconfirmed_sats, 0);
    assert.equal(snapshot.utxo_count, 1);
    assert.equal(snapshot.unit, 'BTC');
    assert.deepEqual(
      [...mock.fetchedAddresses].sort(),
      [LYRA_LEGACY, LYRA_SEGWIT].sort(),
      'both same-key forms are queried',
    );
    assert.equal(snapshot.address_forms.length, 2);
    const segwitForm = snapshot.address_forms.find((form) => form.address === LYRA_SEGWIT);
    assert.equal(segwitForm.total_sats, 52000);
    assert.equal(segwitForm.utxo_count, 1);
    assert.equal(segwitForm.carrier_locked_sats, 0);
    const legacyForm = snapshot.address_forms.find((form) => form.address === LYRA_LEGACY);
    assert.equal(legacyForm.total_sats, 0);
    assert.equal(legacyForm.error, undefined);
  } finally {
    mock.restore();
  }
});

test('BUG-1: the merge is symmetric — a bc1q… read also sums the legacy mirror', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const mock = mockLyraBtcFetch();
  try {
    const snapshot = await getWalletBalanceSnapshot('btc', LYRA_SEGWIT);
    assert.equal(snapshot.total_sats, 52000);
    assert.equal(snapshot.address, LYRA_SEGWIT, 'the as-passed form stays the snapshot address');
    assert.equal(snapshot.address_forms[0].address, LYRA_SEGWIT, 'the as-passed form leads the breakdown');
    assert.equal(snapshot.address_forms[1].address, LYRA_LEGACY);
  } finally {
    mock.restore();
  }
});

test('BUG-1 backward compat: an address without a derivable counterpart keeps the single-form shape', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const originalFetch = global.fetch;
  let btcFetches = 0;
  global.fetch = async (url) => {
    const href = String(url);
    if (!href.includes('/wallet-api/v3/address/btc-utxo')) {
      throw new Error(`unexpected fetch: ${href}`);
    }
    btcFetches += 1;
    return jsonResponse({
      code: 0,
      data: [
        { txId: 't1', outputIndex: 0, satoshis: 700, confirmed: true },
        { txId: 't2', outputIndex: 1, value: 300, confirmed: false },
      ],
    });
  };
  try {
    const snapshot = await getWalletBalanceSnapshot('btc', '1BtcAddr1');
    assert.equal(btcFetches, 1, 'no counterpart → exactly one form is queried');
    assert.equal(snapshot.total_sats, 1000);
    assert.equal(snapshot.confirmed_sats, 700);
    assert.equal(snapshot.unconfirmed_sats, 300);
    assert.equal(snapshot.address_forms, undefined, 'single-form reads keep the pre-BUG-1 shape');
  } finally {
    global.fetch = originalFetch;
  }
});

test('BUG-1: a failed counterpart leg degrades to an error entry instead of losing the read', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const mock = mockLyraBtcFetch({ failSegwit: true });
  try {
    const snapshot = await getWalletBalanceSnapshot('btc', LYRA_LEGACY);
    assert.equal(snapshot.total_sats, 0, 'the SegWit leg failed, so nothing is counted for it');
    const segwitForm = snapshot.address_forms.find((form) => form.address === LYRA_SEGWIT);
    assert.match(segwitForm.error, /segwit leg index down/);
    assert.equal(segwitForm.total_sats, 0);
    const legacyForm = snapshot.address_forms.find((form) => form.address === LYRA_LEGACY);
    assert.equal(legacyForm.error, undefined);
  } finally {
    mock.restore();
  }
});

test('BUG-1: when both same-key legs fail, the read throws like the single-form path did', async () => {
  const { getWalletBalanceSnapshot } = loadWalletQueryService();
  const mock = mockLyraBtcFetch({ failLegacy: true, failSegwit: true });
  try {
    await assert.rejects(
      () => getWalletBalanceSnapshot('btc', LYRA_LEGACY),
      /rate limited/,
    );
  } finally {
    mock.restore();
  }
});

test('BUG-1: batched bot balances merge the same-key SegWit form too', async () => {
  const { getMetabotWalletBalances } = loadWalletQueryService();
  const mock = mockLyraBtcFetch();
  const store = {
    getMetabotById(id) {
      if (id !== 1) return null;
      return {
        id,
        name: 'LyraLikeBot',
        mvc_address: LYRA_LEGACY,
        btc_address: LYRA_LEGACY,
        doge_address: 'DogeAddr1',
        public_key: 'pk',
      };
    },
  };
  try {
    const result = await getMetabotWalletBalances(store, { metabotIds: [1], chains: ['btc'] });
    const entry = result.entries[0];
    assert.equal(entry.balances.btc.total_sats, 52000, 'pre-BUG-1 the batched read also reported 0');
    assert.equal(entry.addresses.btc, LYRA_LEGACY);
    assert.equal(entry.balances.btc.address_forms.find((form) => form.address === LYRA_SEGWIT).total_sats, 52000);
  } finally {
    mock.restore();
  }
});
