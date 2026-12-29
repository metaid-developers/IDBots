/**
 * Offline stand-in for the chain-data hosts the NFT v3 Market V2 code talks
 * to (Metalet wallet-api v4, open-api-mvc), served from a plain snapshot of
 * an in-memory chain. It mirrors the live mainnet behaviour observed on
 * 2026-12-29:
 *  - NFT UTXO lookups are keyed by the indexer genesis only;
 *  - the sell-utxo lookup is keyed by the RAW on-chain genesisHash only and
 *    carries neither a price nor an isReady flag;
 *  - Metalet NFT rows carry the indexer genesis + sensibleId, also for the
 *    NFT locked at a listing contract address.
 * "Unspent" means no tx in the snapshot spends the output. Any other URL —
 * broadcast included — is an error, so a test fails loudly on unexpected
 * network use. Nothing here touches the network.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const METALET = 'https://www.metalet.space';
const OPENAPI = 'https://api.microvisionchain.com/open-api-mvc';

/** Plain-JSON snapshot of a `createMarketV2Fixture()` chain (see tests/harness/mvcNftMarketV2Fixture.mjs). */
export function snapshotOf(fx) {
  return {
    txs: [...fx.txs].map(([txid, hex]) => [String(txid).toLowerCase(), hex]),
    queryGenesis: fx.queryGenesis,
    rawGenesis: fx.genesisHash.toString('hex'),
  };
}

/**
 * Build a `fetch`-compatible function over `snapshot`. Pass a function
 * instead of the object to serve a chain that keeps growing during a test
 * (it is re-read at the start of every request).
 * @returns {Function & { calls: string[] }} the fetch stand-in; `.calls` records every URL requested.
 */
export function createMockFetch(snapshot, { failMetalet = false, mixedUpIndex = false, log = null } = {}) {
  const mc = require('meta-contract');
  const mv2 = require('../../dist-electron/main/libs/mvc-nft-market-v2/index.js');
  const { mvc } = mc;
  let current = typeof snapshot === 'function' ? null : snapshot;
  const parsed = new Map();
  const spent = new Set();
  const txOf = (txid, hex) => {
    if (!parsed.has(txid)) parsed.set(txid, new mvc.Transaction(hex));
    return parsed.get(txid);
  };
  const chain = () => current.txs.map(([txid, hex]) => [txid.toLowerCase(), hex]);
  const refreshSpent = () => {
    for (const [txid, hex] of chain()) {
      for (const input of txOf(txid, hex).inputs) {
        spent.add(`${Buffer.from(input.prevTxId).toString('hex')}:${Number(input.outputIndex)}`);
      }
    }
  };
  const unspentOutputs = () => {
    refreshSpent();
    const rows = [];
    for (const [txid, hex] of chain()) {
      txOf(txid, hex).outputs.forEach((output, txIndex) => {
        if (!spent.has(`${txid}:${txIndex}`)) rows.push({ txid, txIndex, output, script: output.script.toBuffer() });
      });
    }
    return rows;
  };
  const p2pkhOf = (address) => mv2.p2pkhScriptFromAddress(address).toBuffer();
  const fundingRows = (address) => unspentOutputs()
    .filter(({ script }) => script.equals(p2pkhOf(address)))
    .map(({ txid, txIndex, output }) => ({ txid, outIndex: txIndex, value: Number(output.satoshis), height: 100, flag: '0' }));
  const nftRows = () => unspentOutputs()
    .filter(({ script }) => mv2.isNftScript(script))
    .map(({ txid, txIndex, output, script }) => {
      const data = mv2.parseNftDataPart(script);
      return {
        address: mv2.addressFromHash160(Buffer.from(data.nftAddress)),
        txId: txid,
        txIndex,
        codeHash: mv2.getNftScriptCodeHash(script).toString('hex'),
        genesis: mv2.getNftQueryGenesis(script),
        sensibleId: data.sensibleID.toString('hex'),
        tokenIndex: Number(data.tokenIndex),
        satoshi: Number(output.satoshis),
      };
    });
  const listingRows = () => unspentOutputs()
    .map(({ txid, txIndex, output, script }) => ({ out: { txid, txIndex }, script, satoshis: Number(output.satoshis), listing: mv2.parseMarketV2ListingScript(script) }))
    .filter(({ listing }) => listing)
    .map(({ out, listing, satoshis }) => ({
      txid: out.txid,
      txIndex: out.txIndex,
      codeHash: listing.nftCodeHash.toString('hex'),
      genesis: listing.nftGenesis.toString('hex'),
      tokenIndex: Number(listing.tokenIndex),
      // Live rows carry neither a price nor an isReady flag.
      satoshiString: String(satoshis),
      satoshi: satoshis,
      address: mv2.addressFromHash160(Buffer.from(listing.sellerAddr)),
    }));

  const mockFetch = async (url, init) => {
    if (typeof snapshot === 'function') current = snapshot();
    const target = new URL(String(url));
    mockFetch.calls.push(target.href);
    log?.(target.href);
    if ((init?.method ?? 'GET') !== 'GET') {
      throw new Error(`mock chain: unexpected ${init.method} ${target.href} (nothing may be broadcast from a test)`);
    }
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const text = (body) => new Response(body, { status: 200, headers: { 'Content-Type': 'text/plain' } });

    if (target.href.startsWith(`${METALET}/wallet-api/v4/mvc/tx/raw`)) {
      const wanted = target.searchParams.get('txId').toLowerCase();
      const hex = chain().find(([txid]) => txid === wanted)?.[1];
      return hex ? json({ code: 0, message: 'success', data: hex }) : json({ code: 404, message: 'tx not found' });
    }
    if (target.href.startsWith(`${METALET}/wallet-api/v4/mvc/address/contract/nft/utxo-list`)) {
      if (failMetalet) throw new Error('ECONNRESET');
      const address = target.searchParams.get('address');
      return json({ code: 0, message: 'success', data: { list: nftRows().filter((row) => row.address === address) } });
    }
    if (target.href.startsWith(`${METALET}/wallet-api/v4/mvc/address/utxo-list`)) {
      if (failMetalet) throw new Error('ECONNRESET');
      return json({ code: 0, message: 'success', data: { list: fundingRows(target.searchParams.get('address')) } });
    }
    if (target.href.startsWith(OPENAPI) && target.pathname.endsWith('/raw')) {
      const wanted = target.pathname.split('/').filter(Boolean).find((part) => /^[0-9a-f]{64}$/.test(part));
      const hex = chain().find(([txid]) => txid === wanted)?.[1];
      if (!hex) return new Response('tx not found', { status: 404 });
      return text(hex);
    }
    const nftMatch = target.pathname.match(/\/contract\/nft\/genesis\/([0-9a-f]+)\/([0-9a-f]+)\/utxo$/);
    if (nftMatch && target.href.startsWith(OPENAPI)) {
      const [, codehash, genesis] = nftMatch;
      const tokenIndex = target.searchParams.get('tokenIndex');
      // Only the indexer genesis is known here; the raw form returns an empty list.
      if (genesis !== current.queryGenesis) return json([]);
      return json(nftRows().filter((row) => row.codeHash === codehash
        && row.genesis === genesis
        && (mixedUpIndex || String(row.tokenIndex) === tokenIndex)));
    }
    const sellMatch = target.pathname.match(/\/contract\/nft\/sell\/genesis\/([0-9a-f]+)\/([0-9a-f]+)\/utxo$/);
    if (sellMatch && target.href.startsWith(OPENAPI)) {
      const [, codehash, genesisHash] = sellMatch;
      const tokenIndex = target.searchParams.get('tokenIndex');
      // Only the RAW on-chain genesisHash is known here; the indexer form returns an empty list.
      if (genesisHash !== current.rawGenesis) return json([]);
      return json(listingRows().filter((row) => row.codeHash === codehash
        && row.genesis === genesisHash
        && String(row.tokenIndex) === tokenIndex));
    }
    throw new Error(`mock chain: unexpected request ${target.href}`);
  };
  mockFetch.calls = [];
  return mockFetch;
}
