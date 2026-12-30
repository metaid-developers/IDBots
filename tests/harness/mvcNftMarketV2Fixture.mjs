/**
 * Offline fixture for the NFT v3 + Market V2 builders: an in-memory chain
 * holding a mock NFT v3 lineage plus wallet UTXOs. Same scaffolding as the
 * production market service tests: the NFT script is built by the SDK with the
 * frozen mainnet code hashes, and the two previous hops carry fake sighash
 * preimages so the ownership backtrace can find the NFT-carrying input.
 * Nothing here touches the network.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mc = require('meta-contract');

const { mvc } = mc;
const SDK = mc.NftMarketV2Sdk;
const Common = mc.MarketV2Common;

export const NFT_V3_CODE_HASH = String(SDK.NFT_V3_CODE_HASH).toLowerCase();
export const NFT_SELL_SPACE_V2_CODE_HASH = String(SDK.NFT_SELL_SPACE_V2_CODE_HASH).toLowerCase();
export const NFT_SELL_FT_V2_CODE_HASH = String(SDK.NFT_SELL_FT_V2_CODE_HASH).toLowerCase();

const keyFor = (label) => new mvc.PrivateKey(new mvc.crypto.BN(createHash('sha256').update(label).digest()));
const p2pkh = (address) => mvc.Script.buildPublicKeyHashOut(address);

/** sighash preimage whose scriptCode is `scriptBuf` (test scaffolding only). */
function fakePreimage(scriptBuf) {
  const head = Buffer.alloc(4 + 32 + 32 + 36);
  let varint;
  if (scriptBuf.length < 0xfd) varint = Buffer.from([scriptBuf.length]);
  else { varint = Buffer.alloc(3); varint[0] = 0xfd; varint.writeUInt16LE(scriptBuf.length, 1); }
  return Buffer.concat([head, varint, scriptBuf, Buffer.alloc(8 + 4 + 32 + 4 + 4)]);
}

const newTx = () => { const tx = new mvc.Transaction(); tx.version = Common.TX_VERSION; return tx; };

/**
 * Key + address for a wallet derived from a mnemonic exactly the way the host
 * workers derive theirs (CoinType.MVC, AddressType.LegacyMvc, livenet,
 * address index 0). Lets a subprocess worker sign for a fixture party.
 */
export async function deriveFixtureKey(mnemonic) {
  const { MvcWallet, CoinType, AddressType } = await import('@metalet/utxo-wallet-service');
  const wallet = await new MvcWallet({
    coinType: CoinType.MVC,
    addressType: AddressType.LegacyMvc,
    addressIndex: 0,
    network: 'livenet',
    mnemonic,
  });
  const key = new mvc.PrivateKey(wallet.getPrivateKey());
  return { key, address: wallet.getAddress() };
}

/**
 * `seller` / `buyer` are optional `{ key, address }` parties (see
 * deriveFixtureKey); by default the parties are derived from fixed labels.
 *
 * @returns {{
 *   txs: Map<string, string>, reader: object, keys: object, addresses: object,
 *   nftScript: Buffer, nftUtxo: object, queryGenesis: string, register: Function,
 *   giveSpace: Function, locateLockedNft: Function, findNftUtxo: Function,
 *   nftScriptOwnerOf: Function,
 * }}
 */
export function createMarketV2Fixture({
  tokenIndex = 802n,
  nftSatoshis = 100000,
  feeRate = 1,
  seller = keyFor('idbots-mv2-fixture-seller'),
  buyer = keyFor('idbots-mv2-fixture-buyer'),
} = {}) {
  const txs = new Map();
  const register = (tx) => {
    txs.set(tx.id, tx.uncheckedSerialize());
    return tx.id;
  };
  const reader = {
    getRawTxHex: async (txid) => {
      const hex = txs.get(String(txid).toLowerCase());
      if (!hex) throw new Error(`fixture: unknown tx ${txid}`);
      return hex;
    },
  };

  // A party is either a PrivateKey (default) or `{ key, address }` from deriveFixtureKey.
  const keys = {
    seller: seller instanceof mvc.PrivateKey ? seller : seller.key,
    buyer: buyer instanceof mvc.PrivateKey ? buyer : buyer.key,
  };
  const addresses = {
    seller: seller instanceof mvc.PrivateKey ? keys.seller.toAddress('livenet').toString() : seller.address,
    buyer: buyer instanceof mvc.PrivateKey ? keys.buyer.toAddress('livenet').toString() : buyer.address,
  };

  // Values lifted from the live MetaBot Avatar v3 collection (mainnet).
  const sensibleID = Buffer.concat([
    Buffer.from('72193ec0e892fc9bd87fa471f92020b4e5f60e5f86e15d95b314ecc137d6e24e', 'hex'),
    Buffer.from('00000000', 'hex'),
  ]);
  const genesisHash = Buffer.from('951a8a7ef279d76462e89b8e911e7e55a4682adb', 'hex');
  const sellerHash = Buffer.from(mvc.Address.fromString(addresses.seller).hashBuffer);
  const nft = SDK.createNftV3Instance({
    metaOutpoint: Buffer.alloc(36, 0),
    address: Buffer.from(sellerHash),
    totalSupply: 9560n,
    tokenIndex,
    genesisHash,
    sensibleID,
  });
  const nftScript = nft.lockingScript.toBuffer();

  const previousTx = newTx();
  Common.addTxInput(previousTx, '00'.repeat(32), 0, p2pkh(addresses.seller), nftSatoshis, true);
  Common.addTxOutput(previousTx, nft.lockingScript, nftSatoshis);
  previousTx.inputs[0].setScript(new mvc.Script().add(fakePreimage(nftScript)));
  const previousTxid = register(previousTx);
  const currentTx = newTx();
  Common.addTxInput(currentTx, previousTxid, 0, nft.lockingScript, nftSatoshis, false);
  Common.addTxOutput(currentTx, nft.lockingScript, nftSatoshis);
  currentTx.inputs[0].setScript(new mvc.Script().add(fakePreimage(nftScript)));
  const currentTxid = register(currentTx);

  /** Register `count` P2PKH UTXOs of `satoshis` owned by `address` and return them as funding candidates. */
  const giveSpace = (address, count, satoshis) => {
    const utxos = [];
    for (let index = 0; index < count; index += 1) {
      const tx = newTx();
      Common.addTxInput(tx, '00'.repeat(32), 100 + index, p2pkh(address), 100000, true);
      Common.addTxOutput(tx, p2pkh(address), satoshis);
      utxos.push({ txId: register(tx), outputIndex: 0, satoshis, address, confirmed: true });
    }
    return utxos;
  };

  const NFT_CODE_LEN = nftScript.length - 155; // script before the pushed data part
  const at = (offset, size) => (script) => script.subarray(script.length - 5 - offset, script.length - 5 - offset + size);
  const ownerOf = at(112, 20);
  const tokenIndexOf = (script) => script.readBigUInt64LE(script.length - 5 - 84);

  /** True for outputs of THIS collection (same code part + proto type 3). */
  const isFixtureNft = (script) => script.length === nftScript.length
    && script.readUInt32LE(script.length - 21) === 3
    && script.subarray(0, NFT_CODE_LEN).equals(nftScript.subarray(0, NFT_CODE_LEN));

  /** Current UTXO of the fixture NFT: null while it sits in no registered output. */
  const findNftUtxo = async () => {
    let found = null;
    for (const [txid, hex] of txs) {
      const tx = new mvc.Transaction(hex);
      tx.outputs.forEach((output, outputIndex) => {
        if (isFixtureNft(output.script.toBuffer())) found = { txId: txid, outputIndex };
      });
    }
    return found;
  };

  /** Indexer stand-in: the NFT UTXO of the target token while locked at the listing contract. */
  const locateLockedNft = async (target) => {
    const found = await findNftUtxo();
    if (!found) return null;
    const tx = new mvc.Transaction(txs.get(found.txId));
    const script = tx.outputs[found.outputIndex].script.toBuffer();
    if (!ownerOf(script).equals(Buffer.from(target.contractHash)) || tokenIndexOf(script) !== BigInt(target.tokenIndex)) return null;
    return found;
  };

  /** Owner hash (20 bytes) of the fixture NFT in its latest registered output. */
  const nftScriptOwnerOf = () => {
    let owner = null;
    for (const hex of txs.values()) {
      for (const output of new mvc.Transaction(hex).outputs) {
        const script = output.script.toBuffer();
        if (isFixtureNft(script)) owner = Buffer.from(ownerOf(script));
      }
    }
    return owner;
  };

  return {
    txs,
    reader,
    register,
    keys,
    addresses,
    feeRate,
    tokenIndex,
    genesisHash,
    sensibleID,
    nftScript,
    nftUtxo: { txId: currentTxid, outputIndex: 0 },
    queryGenesis: mvc.crypto.Hash.sha256ripemd160(Buffer.concat([genesisHash, sensibleID])).toString('hex'),
    findNftUtxo,
    giveSpace,
    locateLockedNft,
    nftScriptOwnerOf,
  };
}

/** Register every tx of a built pair on the fixture chain, in broadcast order. */
export function registerPair(fixture, pair) {
  fixture.register(pair.fundingTx);
  fixture.register(pair.tx);
}

export function outpoint(tx, inputIndex) {
  const input = tx.inputs[inputIndex];
  return `${Buffer.from(input.prevTxId).toString('hex')}:${Number(input.outputIndex)}`;
}

export function satoshisOf(tx) {
  const inputs = tx.inputs.reduce((total, input) => total + Number(input.output.satoshis), 0);
  const outputs = tx.outputs.reduce((total, output) => total + Number(output.satoshis), 0);
  return { inputs, outputs, fee: inputs - outputs, size: tx.uncheckedSerialize().length / 2 };
}

export { mc, mvc };
