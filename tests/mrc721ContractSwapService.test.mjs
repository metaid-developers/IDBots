import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');

const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { MetabotStore } = require('../dist-electron/main/metabotStore.js');
const { createMetaBotWallet } = require('../dist-electron/main/services/metabotWalletService.js');
const { recordMvcFtIssuance } = require('../dist-electron/main/services/mvcFtIssueService.js');
const {
  getMvcSpendSessionSnapshot,
  resetMvcSpendSessionStateForTests,
} = require('../dist-electron/main/services/mvcSpendSessionState.js');

const {
  MRC721_SELL_SPACE_SCRIPT_CODE_HASH,
  MRC721_SELL_FT_SCRIPT_CODE_HASH,
  OFFICIAL_MAINNET_FT_CODE_HASHES,
  buyMrc721ContractListing,
  cancelMrc721ContractListing,
  fetchMrc721CollectionContractSummary,
  fetchMrc721ContractListings,
  fetchMrc721HoldingsWithContractEscrow,
  getMrc721FtSwapCheckpoint,
  listLocalMrc721ContractOrders,
  listMrc721ContractItem,
  listMyMrc721ContractOrders,
  refundMrc721FtSwapCheckpoint,
} = require('../dist-electron/main/services/mrc721ContractSwapService.js');

function disposeStore(sqliteStore, dir) {
  try {
    sqliteStore.close();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows CI tolerant cleanup
  }
}

async function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-mrc721-swap-svc-'));
  const sqliteStore = await SqliteStore.create(dir);
  const db = sqliteStore.getDatabase();
  const saveDb = sqliteStore.getSaveFunction();
  const metabotStore = new MetabotStore(db, saveDb);

  const sellerMnemonic = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
  const buyerMnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

  const sDerived = await createMetaBotWallet({ mnemonic: sellerMnemonic, path: "m/44'/10001'/0'/0/0" });
  const sWal = metabotStore.insertMetabotWallet({ mnemonic: sellerMnemonic, path: "m/44'/10001'/0'/0/0" });
  const sellerBot = metabotStore.createMetabot({
    wallet_id: sWal.id,
    mvc_address: sDerived.mvc_address,
    btc_address: sDerived.btc_address,
    doge_address: sDerived.doge_address,
    public_key: sDerived.public_key,
    chat_public_key: sDerived.chat_public_key,
    name: 'AliceSeller',
    enabled: true,
    metaid: sDerived.metaid,
    globalmetaid: sDerived.globalmetaid,
    metabot_type: 'twin',
    created_by: 'test',
    role: 'seller',
    soul: 'seller',
  });

  const bDerived = await createMetaBotWallet({ mnemonic: buyerMnemonic, path: "m/44'/10001'/0'/0/0" });
  const bWal = metabotStore.insertMetabotWallet({ mnemonic: buyerMnemonic, path: "m/44'/10001'/0'/0/0" });
  const buyerBot = metabotStore.createMetabot({
    wallet_id: bWal.id,
    mvc_address: bDerived.mvc_address,
    btc_address: bDerived.btc_address,
    doge_address: bDerived.doge_address,
    public_key: bDerived.public_key,
    chat_public_key: bDerived.chat_public_key,
    name: 'BobBuyer',
    enabled: true,
    metaid: bDerived.metaid,
    globalmetaid: bDerived.globalmetaid,
    metabot_type: 'worker',
    created_by: 'test',
    role: 'buyer',
    soul: 'buyer',
  });

  return { dir, sqliteStore, db, saveDb, metabotStore, sellerBot, buyerBot };
}

function makeDummyRawTxHex(seedByte) {
  const k = new mvc.PrivateKey();
  const addr = k.toAddress('livenet');
  const tx = new mvc.Transaction();
  tx.version = 10;
  tx.from({
    txId: Buffer.alloc(32, seedByte).toString('hex'),
    outputIndex: 0,
    script: mvc.Script.buildPublicKeyHashOut(addr).toHex(),
    satoshis: 2000,
  });
  tx.to(addr, 1000);
  return { txId: tx.id, txHex: tx.uncheckedSerialize() };
}

test('SqliteStore initializes mrc721_contract_orders and mrc721_ft_swap_checkpoints on startup', async () => {
  const env = await createTempEnv();
  try {
    const tables = env.db
      .exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")[0]
      .values.map((r) => String(r[0]));
    assert.ok(tables.includes('mrc721_contract_orders'));
    assert.ok(tables.includes('mrc721_ft_swap_checkpoints'));
  } finally {
    disposeStore(env.sqliteStore, env.dir);
  }
});

test('Indexer read layer hydrates FT metadata (local DB + open-api-mvc fallback), filters listings, and merges escrowed holdings', async () => {
  const env = await createTempEnv();
  try {
    const localTokenId = '11'.repeat(20);
    const remoteTokenId = '22'.repeat(20);
    const codeHash = OFFICIAL_MAINNET_FT_CODE_HASHES[0];

    recordMvcFtIssuance(env.db, {
      sensibleId: `${'aa'.repeat(32)}00000000`,
      assetKey: `mvc-ft:${codeHash}:${localTokenId}`,
      metabotId: env.sellerBot.id,
      issuerAddress: env.sellerBot.mvc_address,
      receiverAddress: env.sellerBot.mvc_address,
      tokenName: 'Local Bot Coin',
      tokenSymbol: 'LBC',
      decimals: 6,
      allowIncreaseMints: false,
      totalMintedBase: '1000000000',
      codehash: codeHash,
      genesis: localTokenId,
      genesisTxId: 'aa'.repeat(32),
      genesisTxHex: '001122',
      latestMintTxId: 'bb'.repeat(32),
      continuationGenesisOutpoint: null,
      continuationGenesisTxHex: null,
      memo: null,
    });

    const colPinId = `${'cc'.repeat(32)}i0`;
    const itemSpacePin = `${'dd'.repeat(32)}i0`;
    const itemLocalFtPin = `${'ee'.repeat(32)}i0`;
    const itemRemoteFtPin = `${'ff'.repeat(32)}i0`;

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/contract/ft/genesis/')) {
        return {
          ok: true,
          json: async () => ({
            symbol: 'MSP',
            name: 'MetaSo Points',
            decimal: 8,
            icon: 'metafile://icon_msp',
          }),
        };
      }
      if (u.includes('/api/mrc721/contract/listings')) {
        return {
          ok: true,
          json: async () => ({
            code: 1,
            data: {
              list: [
                {
                  itemPinId: itemSpacePin,
                  collectionPinId: colPinId,
                  collectionName: 'Cyber Cats',
                  itemName: 'Cat #1',
                  caVerified: true,
                  active: true,
                  status: 'active',
                  protoType: 104,
                  paymentType: 'space',
                  scriptCodeHash: MRC721_SELL_SPACE_SCRIPT_CODE_HASH,
                  contractAddress: 'contract:1111111111111111111111111111111111111111',
                  lockingScriptHex: '0011',
                  listingOutpoint: `${'71'.repeat(32)}:0`,
                  listingTxId: '71'.repeat(32),
                  itemSats: 546,
                  sellerAddress: env.sellerBot.mvc_address,
                  priceSats: 100_000_000,
                  feeAmount: '0',
                },
                {
                  itemPinId: itemLocalFtPin,
                  collectionPinId: colPinId,
                  collectionName: 'Cyber Cats',
                  itemName: 'Cat #2',
                  caVerified: false,
                  active: true,
                  status: 'active',
                  protoType: 105,
                  paymentType: 'ft',
                  scriptCodeHash: MRC721_SELL_FT_SCRIPT_CODE_HASH,
                  contractAddress: 'contract:2222222222222222222222222222222222222222',
                  lockingScriptHex: '0022',
                  listingOutpoint: `${'72'.repeat(32)}:0`,
                  listingTxId: '72'.repeat(32),
                  itemSats: 546,
                  sellerAddress: env.sellerBot.mvc_address,
                  tokenCodeHash: codeHash,
                  tokenId: localTokenId,
                  tokenAmount: '25500000', // 25.5 LBC (6 decimals)
                  feeAmount: '0',
                },
                {
                  itemPinId: itemRemoteFtPin,
                  collectionPinId: colPinId,
                  collectionName: 'Cyber Cats',
                  itemName: 'Cat #3',
                  caVerified: true,
                  active: true,
                  status: 'active',
                  protoType: 105,
                  paymentType: 'ft',
                  scriptCodeHash: MRC721_SELL_FT_SCRIPT_CODE_HASH,
                  contractAddress: 'contract:3333333333333333333333333333333333333333',
                  lockingScriptHex: '0033',
                  listingOutpoint: `${'73'.repeat(32)}:0`,
                  listingTxId: '73'.repeat(32),
                  itemSats: 546,
                  sellerAddress: env.sellerBot.mvc_address,
                  tokenCodeHash: codeHash,
                  tokenId: remoteTokenId,
                  tokenAmount: '500000000', // 5 MSP (8 decimals)
                  feeAmount: '0',
                },
              ],
            },
          }),
        };
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const allPage = await fetchMrc721ContractListings({
      db: env.db,
      fetchImpl: mockFetch,
    });
    assert.equal(allPage.items.length, 3);
    const localFtRow = allPage.items.find((i) => i.itemPinId === itemLocalFtPin);
    assert.equal(localFtRow.tokenSymbol, 'LBC');
    assert.equal(localFtRow.totalTokenDisplay, '25.5');

    const remoteFtRow = allPage.items.find((i) => i.itemPinId === itemRemoteFtPin);
    assert.equal(remoteFtRow.tokenSymbol, 'MSP');
    assert.equal(remoteFtRow.totalTokenDisplay, '5');

    // Client-side caOnly + tokenSymbol filter
    const mspCaOnly = await fetchMrc721ContractListings({
      caOnly: true,
      tokenSymbol: 'MSP',
      db: env.db,
      fetchImpl: mockFetch,
    });
    assert.equal(mspCaOnly.items.length, 1);
    assert.equal(mspCaOnly.items[0].itemPinId, itemRemoteFtPin);

    // Collection floor summary
    const summary = await fetchMrc721CollectionContractSummary({
      collectionPinId: colPinId,
      db: env.db,
      fetchImpl: mockFetch,
    });
    assert.equal(summary.listedContractCount, 3);
    assert.equal(summary.spaceListingCount, 1);
    assert.equal(summary.ftListingCount, 2);
    assert.equal(summary.floorPriceSats, '100000000');
    assert.equal(summary.floorPriceSpaceDisplay, '1');

    // Merge wallet holdings with contract-escrowed items so seller items never disappear while listed!
    const walletDirectPin = `${'aa'.repeat(32)}i0`;
    const merged = await fetchMrc721HoldingsWithContractEscrow({
      address: env.sellerBot.mvc_address,
      db: env.db,
      fetchImpl: mockFetch,
      fetchAddressItemsFn: async () => [
        {
          itemPinId: walletDirectPin,
          collectionPinId: colPinId,
          collectionName: 'Cyber Cats',
          name: 'Cat #0 (Unlisted)',
          ownerAddress: env.sellerBot.mvc_address,
          output: `${'70'.repeat(32)}:0`,
          outputValue: 1,
        },
      ],
    });
    assert.equal(merged.length, 4);
    const directEntry = merged.find((m) => m.itemPinId === walletDirectPin);
    assert.equal(directEntry.escrowedInContract, false);
    const escrowedEntry = merged.find((m) => m.itemPinId === itemSpacePin);
    assert.equal(escrowedEntry.escrowedInContract, true);
    assert.equal(escrowedEntry.activeContractListing.totalPriceSpaceDisplay, '1');
  } finally {
    disposeStore(env.sqliteStore, env.dir);
  }
});

test('Service SPACE list -> 0-conf listMyOrders -> 0-conf cancel + protected NFT outpoint exclusion', async () => {
  resetMvcSpendSessionStateForTests();
  const env = await createTempEnv();
  try {
    const itemPin = `${'81'.repeat(32)}i0`;
    const otherHeldPinOut = `${'82'.repeat(32)}:0`;
    const thirdHeldPinOut = `${'84'.repeat(32)}:2`;
    const listDummy = makeDummyRawTxHex(0x81);
    const cancelDummy = makeDummyRawTxHex(0x82);
    const capturedWorkerCalls = [];

    const deps = {
      getDb: () => env.db,
      saveDb: env.saveDb,
      metabotStore: env.metabotStore,
      fetchContractConfig: async () => ({
        contracts: {
          mrc721SellForSpace: { scriptCodeHash: MRC721_SELL_SPACE_SCRIPT_CODE_HASH },
          mrc721SellForToken: { scriptCodeHash: MRC721_SELL_FT_SCRIPT_CODE_HASH },
        },
        allowedFtTokenCodeHashes: [...OFFICIAL_MAINNET_FT_CODE_HASHES],
      }),
      fetchItemInfo: async () => ({
        itemPinId: itemPin,
        collectionPinId: `${'90'.repeat(32)}i0`,
        collectionName: 'Pixel Bots',
        name: 'Bot #7',
        ownerAddress: env.sellerBot.mvc_address,
        output: `${'81'.repeat(32)}:0`,
        outputValue: 1,
        genesisChainName: 'mvc',
      }),
      fetchAddressItemsPage: async ({ cursor, size }) => {
        assert.equal(size, 100);
        if (!cursor) {
          return {
            items: [{ itemPinId: itemPin, output: `${'81'.repeat(32)}:0`, outputValue: 1 }],
            cursor: 'held-page-2',
          };
        }
        if (cursor === 'held-page-2') {
          return {
            items: [{ itemPinId: `${'82'.repeat(32)}i0`, output: otherHeldPinOut, outputValue: 546 }],
            cursor: 'held-page-3',
          };
        }
        assert.equal(cursor, 'held-page-3');
        return {
          items: [{ itemPinId: `${'84'.repeat(32)}i2`, output: thirdHeldPinOut, outputValue: 1000 }],
        };
      },
      fetchContractListingInfo: async () => null, // simulate 0-conf lag before indexer catches up
      fetchImpl: async () => ({ ok: true, json: async () => ({ code: 1, data: { list: [] } }) }),
      buildRawTx: async (_store, params) => {
        capturedWorkerCalls.push(params);
        if (params.action === 'list_space') {
          return {
            action: 'list_space',
            txHex: listDummy.txHex,
            txid: listDummy.txId,
            listingOutpoint: `${listDummy.txId}:0`,
            contractAddress: 'contract:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            lockingScriptHex: 'deadbeef',
            itemSats: 546,
            spentOutpoints: [`${'81'.repeat(32)}:0`, `${'83'.repeat(32)}:1`],
            changeUtxo: {
              txId: listDummy.txId,
              outputIndex: 1,
              satoshis: 20_000,
              address: env.sellerBot.mvc_address,
              height: -1,
            },
            feeSats: 420,
          };
        }
        if (params.action === 'cancel') {
          return {
            action: 'cancel',
            txHex: cancelDummy.txHex,
            txid: cancelDummy.txId,
            kind: 'space',
            returnedItemOutpoint: `${cancelDummy.txId}:0`,
            returnedItemSats: 546,
            spentOutpoints: [`${listDummy.txId}:0`],
            feeSats: 6100,
          };
        }
        throw new Error(`Unexpected action: ${params.action}`);
      },
      broadcastTx: async (rawHex) => new mvc.Transaction(rawHex).id,
    };

    const listed = await listMrc721ContractItem(deps, {
      metabotId: env.sellerBot.id,
      itemPinId: itemPin,
      paymentType: 'space',
      priceSpace: '0.25',
    });
    assert.equal(listed.priceSats, '25000000');
    assert.equal(listed.totalPriceSpaceDisplay, '0.25');
    assert.ok(
      capturedWorkerCalls[0].excludeOutpoints.includes(otherHeldPinOut),
      'Other held MRC-721 outpoints must be excluded from funding UTXOs',
    );
    assert.ok(
      capturedWorkerCalls[0].excludeOutpoints.includes(thirdHeldPinOut),
      'Held MRC-721 outpoints beyond the first page must be excluded from funding UTXOs',
    );

    // 0-conf listMyMrc721ContractOrders surfaces local listed row immediately
    const myOrdersBeforeCancel = await listMyMrc721ContractOrders(deps, {
      metabotId: env.sellerBot.id,
    });
    assert.equal(myOrdersBeforeCancel.activeListings.length, 1);
    assert.equal(myOrdersBeforeCancel.activeListings[0].confirmed, false);

    // 0-conf cancel succeeds via local SQLite fallback even while indexer returns null!
    const cancelled = await cancelMrc721ContractListing(deps, {
      metabotId: env.sellerBot.id,
      itemPinId: itemPin,
    });
    assert.equal(cancelled.txId, cancelDummy.txId);
    assert.equal(cancelled.returnedItemSats, 546);

    const localOrders = listLocalMrc721ContractOrders(env.db, { metabotId: env.sellerBot.id });
    assert.equal(localOrders[0].status, 'cancelled');
    assert.equal(localOrders[0].cancelTxId, cancelDummy.txId);

    const spendSnap = getMvcSpendSessionSnapshot(env.sellerBot.id);
    assert.ok(spendSnap.excludeOutpoints.includes(`${listDummy.txId}:0`));
  } finally {
    disposeStore(env.sqliteStore, env.dir);
  }
});

test('MRC-721 funding stops before building or broadcasting if the holdings scan is incomplete', async (t) => {
  const itemPinId = `${'85'.repeat(32)}i0`;
  const itemInfo = { itemPinId, output: `${'85'.repeat(32)}:0`, outputValue: 546 };
  const buildRawTx = t.mock.fn();
  const broadcastTx = t.mock.fn();
  const list = (fetchAddressItemsPage) => listMrc721ContractItem({
    metabotStore: { getMetabotById: () => ({ mvc_address: 'seller' }) },
    fetchContractConfig: async () => null,
    fetchAddressItemsPage,
    buildRawTx,
    broadcastTx,
  }, { metabotId: 7, itemPinId, itemInfo, paymentType: 'space', priceSpace: '0.25' });

  await assert.rejects(list(async () => { throw new Error('holdings index unavailable'); }),
    /holdings index unavailable/);
  await assert.rejects(list(async ({ cursor }) => {
    if (!cursor) return { items: [itemInfo], cursor: 'next' };
    throw new Error('second page unavailable');
  }), /second page unavailable/);
  await assert.rejects(list(async () => ({ items: [{ itemPinId }] })), /held MRC-721 outpoint/);
  await assert.rejects(list(async () => ({ items: [{ output: 'invalid' }] })), /held MRC-721 outpoint/);

  const cycle = t.mock.fn(async ({ cursor }) => ({ items: [], cursor: cursor === 'a' ? 'b' : 'a' }));
  await assert.rejects(list(cycle), /pagination did not advance/);
  assert.equal(cycle.mock.callCount(), 3);
  const endless = t.mock.fn(async ({ cursor }) => ({ items: [], cursor: String(Number(cursor ?? 0) + 1) }));
  await assert.rejects(list(endless), /page protection limit/);
  assert.equal(endless.mock.callCount(), 250);

  // Exercise the real page decoder. A malformed success envelope must
  // never turn into an empty wallet or a premature end of pagination.
  let data;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 1, data }));
  for (data of [null, {}, { list: null }, { list: [], cursor: 123 }]) {
    await assert.rejects(list(), /Invalid MRC-721 holdings page/);
  }
  assert.equal(buildRawTx.mock.callCount(), 0);
  assert.equal(broadcastTx.mock.callCount(), 0);
});

test('FT Buy crash-safe checkpoint before broadcast + race auto-refund + anti-phishing highFee guard', async () => {
  resetMvcSpendSessionStateForTests();
  const env = await createTempEnv();
  try {
    const itemPin = `${'91'.repeat(32)}i0`;
    const prepDummy = makeDummyRawTxHex(0x91);
    const routeCheckDummy = makeDummyRawTxHex(0x92);
    const depositDummy = makeDummyRawTxHex(0x93);
    const prevTokenDummy = makeDummyRawTxHex(0x94);
    const settleDummy = makeDummyRawTxHex(0x95);
    const refundCheckDummy = makeDummyRawTxHex(0x96);
    const refundDummy = makeDummyRawTxHex(0x97);

    const baseFtListing = {
      itemPinId: itemPin,
      collectionPinId: `${'90'.repeat(32)}i0`,
      collectionName: 'Genesis Passes',
      itemName: 'Pass #9',
      active: true,
      status: 'active',
      protoType: 105,
      paymentType: 'ft',
      scriptCodeHash: MRC721_SELL_FT_SCRIPT_CODE_HASH,
      contractAddress: 'contract:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      lockingScriptHex: 'cafebabe',
      listingOutpoint: `${'99'.repeat(32)}:0`,
      listingTxId: '99'.repeat(32),
      itemSats: 546,
      sellerAddress: env.sellerBot.mvc_address,
      tokenCodeHash: OFFICIAL_MAINNET_FT_CODE_HASHES[0],
      tokenId: '33'.repeat(20),
      tokenSymbol: 'MSP',
      tokenDecimals: 8,
      tokenAmount: '1000000000',
      totalTokenAmount: '1000000000',
      totalTokenDisplay: '10',
      feeAmount: '0',
      highFee: false,
    };

    // High-fee listing blocked unless allowHighFee=true
    await assert.rejects(
      () =>
        buyMrc721ContractListing(
          { metabotStore: env.metabotStore },
          {
            metabotId: env.buyerBot.id,
            itemPinId: itemPin,
            listing: { ...baseFtListing, highFee: true },
          },
        ),
      /abnormally high platform fee/,
    );

    // Self-buy blocked
    await assert.rejects(
      () =>
        buyMrc721ContractListing(
          { metabotStore: env.metabotStore },
          {
            metabotId: env.sellerBot.id,
            itemPinId: itemPin,
            listing: baseFtListing,
          },
        ),
      /belongs to your own wallet/,
    );

    // Simulate SettleTx failing due to another buyer winning the race -> auto-refund executes!
    let checkpointStageBeforeFirstBroadcast = null;
    const broadcastSequence = [];

    const raceDeps = {
      getDb: () => env.db,
      saveDb: env.saveDb,
      metabotStore: env.metabotStore,
      fetchAddressItemsPage: async () => ({ items: [] }),
      buildRawTx: async (_store, params) => {
        if (params.action === 'buy_ft') {
          return {
            action: 'buy_ft',
            prepTxHex: prepDummy.txHex,
            prepTxId: prepDummy.txId,
            depositRouteCheckTxHex: routeCheckDummy.txHex,
            depositRouteCheckTxId: routeCheckDummy.txId,
            depositTxHex: depositDummy.txHex,
            depositTxId: depositDummy.txId,
            prevTokenTxHex: prevTokenDummy.txHex,
            settleTxHex: settleDummy.txHex,
            settleTxId: settleDummy.txId,
            buyEscrowVout: 0,
            depositTokenVout: 0,
            tokenCodeHash: baseFtListing.tokenCodeHash,
            tokenId: baseFtListing.tokenId,
            totalTokenAmount: '1000000000',
            spentOutpoints: [`${'aa'.repeat(32)}:0`],
          };
        }
        if (params.action === 'refund_ft') {
          return {
            action: 'refund_ft',
            refundCheckTxHex: refundCheckDummy.txHex,
            refundCheckTxId: refundCheckDummy.txId,
            refundTxHex: refundDummy.txHex,
            refundTxId: refundDummy.txId,
            refundedTokenAmount: '1000000000',
            tokenCodeHash: baseFtListing.tokenCodeHash,
            tokenId: baseFtListing.tokenId,
            spentOutpoints: [`${prepDummy.txId}:0`, `${depositDummy.txId}:0`],
          };
        }
        throw new Error(`Unexpected action: ${params.action}`);
      },
      broadcastTx: async (rawHex) => {
        if (broadcastSequence.length === 0) {
          const rows = env.db.exec('SELECT checkpoint_id, stage FROM mrc721_ft_swap_checkpoints');
          checkpointStageBeforeFirstBroadcast = rows[0]?.values?.[0]?.[1] ?? null;
        }
        const txId = new mvc.Transaction(rawHex).id;
        broadcastSequence.push(txId);
        if (txId === settleDummy.txId) {
          throw new Error('258: txn-mempool-conflict (Missing inputs)');
        }
        return txId;
      },
    };

    const raceOutcome = await buyMrc721ContractListing(raceDeps, {
      metabotId: env.buyerBot.id,
      itemPinId: itemPin,
      listing: baseFtListing,
    });

    assert.equal(
      checkpointStageBeforeFirstBroadcast,
      'prepared',
      'SQLite checkpoint MUST be persisted before PrepTx broadcast',
    );
    assert.equal(raceOutcome.status, 'race_refunded');
    assert.equal(raceOutcome.refundTxId, refundDummy.txId);
    assert.deepEqual(broadcastSequence, [
      prepDummy.txId,
      routeCheckDummy.txId,
      depositDummy.txId,
      settleDummy.txId,
      refundCheckDummy.txId,
      refundDummy.txId,
    ]);

    const cpAfter = getMrc721FtSwapCheckpoint(env.db, raceOutcome.checkpointId);
    assert.equal(cpAfter.stage, 'refunded');
    assert.equal(cpAfter.refundTxId, refundDummy.txId);

    // Idempotent repeat refund returns existing refunded record without re-broadcasting
    const repeatRefund = await refundMrc721FtSwapCheckpoint(raceDeps, {
      metabotId: env.buyerBot.id,
      checkpointId: raceOutcome.checkpointId,
    });
    assert.equal(repeatRefund.refundTxId, refundDummy.txId);
    assert.equal(broadcastSequence.length, 6);
  } finally {
    disposeStore(env.sqliteStore, env.dir);
  }
});
