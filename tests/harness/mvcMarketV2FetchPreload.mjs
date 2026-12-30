/**
 * `node --import` preload for offline subprocess tests of the compiled wallet
 * workers: replaces the global `fetch` with the mock chain
 * (mvcMarketV2MockChain.mjs) built from the snapshot named by
 * $IDBOTS_TEST_CHAIN_SNAPSHOT, so a real worker process runs end to end
 * without any network access. Every requested URL is appended to
 * $IDBOTS_TEST_CHAIN_LOG when set.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createMockFetch } from './mvcMarketV2MockChain.mjs';

const snapshotPath = process.env.IDBOTS_TEST_CHAIN_SNAPSHOT;
if (snapshotPath) {
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  const logPath = process.env.IDBOTS_TEST_CHAIN_LOG;
  globalThis.fetch = createMockFetch(snapshot, {
    log: logPath ? (url) => appendFileSync(logPath, `${url}\n`) : null,
  });
}
