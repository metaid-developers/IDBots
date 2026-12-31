import React from 'react';
import type { AssetBridgeAssetsCardData } from './assetBridgeCardSyntax';
import {
  dispatchSuiteComposerDraft,
  SuiteTokenAvatar,
  TK_CARD_SHELL,
  TK_CHIP_BTN,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';

export interface AssetBridgeAssetsCardProps {
  data: AssetBridgeAssetsCardData;
}

const AssetBridgeAssetsCard: React.FC<AssetBridgeAssetsCardProps> = ({ data }) => {
  const assets = data.assets ?? [];

  return (
    <div data-asset-bridge-card="assets" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol="BRG" chain="mvc" glyphOverride="⇄" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                {ct('MetaID Market Cross-Chain Bridge', 'MetaID Market 跨链资产桥')}
              </span>
              <span className="rounded-[6px] border border-[#0ea5e9]/30 bg-[#0ea5e9]/[0.12] px-[5.5px] py-[1px] text-[9.5px] font-semibold text-[#0369a1] dark:border-[#38bdf8]/30 dark:bg-[#38bdf8]/[0.14] dark:text-[#38bdf8]">
                BTC ⇄ MVC
              </span>
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
              {ct(
                `Fees: BTC ${data.feeBtc} sat/vB · MVC ${data.feeMvc} sat/B`,
                `参考费率：BTC ${data.feeBtc} sat/vB · MVC ${data.feeMvc} sat/B`,
              )}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2]">
          {ct(`${assets.length} pairs`, `${assets.length} 组资产`)}
        </span>
      </div>

      {data.mintPaused && (
        <div className="mt-2 rounded-[9px] border border-amber-500/30 bg-amber-500/[0.11] px-2.5 py-1.5 text-[11px] font-medium text-[#b45309] dark:text-[#fbbf24]">
          {data.mintPausedMessage || ct('BTC → MVC minting is temporarily paused.', 'BTC → MVC 铸造方向暂时维护中。')}
        </div>
      )}

      {assets.length === 0 ? (
        <div className={`mt-[10px] text-center text-[12px] text-[#5b6472] dark:text-[#9aa3b2] ${TK_INSET_BOX}`}>
          {ct('No bridgeable asset pairs currently online.', '当前暂无在线的可跨链资产。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[7px] [font-variant-numeric:tabular-nums]">
          {assets.map((pair) => {
            const mintOpen = pair.isEnableMint && !data.mintPaused;
            const redeemOpen = pair.isEnableRedeem;
            return (
              <div
                key={`${pair.network}:${pair.originTokenId}:${pair.targetTokenGenesis}`}
                className="rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] dark:border-white/[0.07] dark:bg-white/[0.045]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <SuiteTokenAvatar symbol={pair.originSymbol} chain={pair.network === 'BTC' ? 'btc' : 'mvc'} />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                        {pair.originSymbol} ⇄ {pair.targetSymbol}
                      </div>
                      <div className="text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">
                        {pair.network === 'BTC' ? 'BTC Native ⇄ MVC FT v3' : 'BTC MRC-20 ⇄ MVC FT v3'}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 text-[9.5px] font-semibold">
                    <span className={`rounded-[5px] px-1.5 py-0.5 ${mintOpen ? 'bg-[#0f9d68]/[0.13] text-[#0f9d68] dark:text-[#34d399]' : 'bg-slate-900/[0.06] text-[#8a94a6]'}`}>
                      {mintOpen ? ct('BTC→MVC', 'BTC→MVC') : ct('Mint off', '暂停铸造')}
                    </span>
                    <span className={`rounded-[5px] px-1.5 py-0.5 ${redeemOpen ? 'bg-[#0ea5e9]/[0.13] text-[#0369a1] dark:text-[#38bdf8]' : 'bg-slate-900/[0.06] text-[#8a94a6]'}`}>
                      {redeemOpen ? ct('MVC→BTC', 'MVC→BTC') : ct('Redeem off', '暂停赎回')}
                    </span>
                  </div>
                </div>

                {pair.remaining24hMintAmount && (
                  <div className="mt-1 font-mono text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">
                    {ct('24h mint remaining', '24h 剩余额度')}: {pair.remaining24hMintAmount} {pair.originSymbol}
                  </div>
                )}

                <div className="mt-[7px] flex flex-wrap items-center gap-1.5">
                  {mintOpen && (
                    <button
                      type="button"
                      className={TK_CHIP_BTN}
                      onClick={() =>
                        dispatchSuiteComposerDraft(
                          ct(
                            `Quote bridging ${pair.originSymbol} from BTC to MVC (${pair.targetSymbol}). Amount: `,
                            `帮我将 BTC 链上的 ${pair.originSymbol} 跨链转换成 MVC 链上的 ${pair.targetSymbol}，数量：`,
                          ),
                          { onlyIfEmpty: true },
                        )
                      }
                    >
                      {ct(`${pair.originSymbol} → ${pair.targetSymbol}`, `${pair.originSymbol} → ${pair.targetSymbol}`)}
                    </button>
                  )}
                  {redeemOpen && (
                    <button
                      type="button"
                      className={TK_CHIP_BTN}
                      onClick={() =>
                        dispatchSuiteComposerDraft(
                          ct(
                            `Quote bridging ${pair.targetSymbol} from MVC to BTC (${pair.originSymbol}). Amount: `,
                            `帮我将 MVC 链上的 ${pair.targetSymbol} 跨链转换成 BTC 链上的 ${pair.originSymbol}，数量：`,
                          ),
                          { onlyIfEmpty: true },
                        )
                      }
                    >
                      {ct(`${pair.targetSymbol} → ${pair.originSymbol}`, `${pair.targetSymbol} → ${pair.originSymbol}`)}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default AssetBridgeAssetsCard;
