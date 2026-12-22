import { z } from 'zod';
import type { AssetBridgeJobView } from '../../renderer/components/chat/assetBridgeCardSyntax';
import { buildAssetBridgeCardFence } from '../../renderer/components/chat/assetBridgeCardSyntax';
import { ASSET_BRIDGE_ENABLED } from '../services/assetBridgeFeature';
import type { OctopusAssetListData } from '../services/octopusBridgeClient';

type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>,
) => unknown;

export interface AssetBridgeToolsControl {
  listSupportedAssets?(): Promise<OctopusAssetListData>;
  createQuote(input: {
    sessionId: string;
    metabotId: number;
    asset: string;
    fromChain: 'btc' | 'mvc';
    amount: string;
    onComplete?: string | null;
    btcFeeRate?: number;
  }): Promise<AssetBridgeJobView>;
  getJob(jobId: string): AssetBridgeJobView | null;
  listJobs(metabotId: number, limit?: number): AssetBridgeJobView[];
}

function textResult(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

function cardResult(text: string, job: AssetBridgeJobView, isError = false) {
  return {
    content: [
      { type: 'text' as const, text },
      { type: 'text' as const, text: buildAssetBridgeCardFence(job) },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function summarize(job: AssetBridgeJobView): string {
  return `${job.jobId}: ${job.amountDisplay} ${job.symbol} ${job.sourceChain.toUpperCase()} -> ${job.targetChain.toUpperCase()} ${job.targetSymbol}; state=${job.state}; blockers=${job.blockers.length}`;
}

function formatAssetListSummary(data: OctopusAssetListData): string {
  const lines: string[] = [
    `MetaID Market Bridge (${data.net || 'livenet'}) · default fees: BTC ${data.feeBtc} sat/vB, MVC ${data.feeMvc} sat/B · BTC limits: ${data.amountLimitMinimum}–${data.amountLimitMaximum} sats${data.mintPaused ? ` · MINT PAUSED: ${data.mintPausedMessage || 'temporarily paused'}` : ''}`,
  ];
  for (const pair of data.assetList ?? []) {
    const mintFlag = pair.isEnableMint === false ? 'mint:disabled' : 'mint:enabled';
    const redeemFlag = pair.isEnableRedeem === false ? 'redeem:disabled' : 'redeem:enabled';
    const route = pair.network === 'BTC'
      ? `BTC (BTC) ⇄ ${pair.targetSymbol} (MVC FT v3, genesis=${pair.targetTokenGenesis})`
      : `${pair.originSymbol} (BTC MRC-20, id=${pair.originTokenId}) ⇄ ${pair.targetSymbol} (MVC FT v3, genesis=${pair.targetTokenGenesis})`;
    lines.push(`- ${route} · decimals=${pair.decimals} · ${mintFlag}, ${redeemFlag}`);
  }
  return lines.join('\n');
}

export function buildAssetBridgeAgentTools(deps: {
  tool: SdkToolFactory;
  control: AssetBridgeToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
}): unknown[] {
  // Kill switch: while the asset bridge is masked, MetaBot gets no bridge tools
  // no matter which caller asks for them (see assetBridgeFeature.ts).
  if (!ASSET_BRIDGE_ENABLED) return [];
  const { tool, control, sessionId, resolveMetabotId } = deps;
  return [
    tool(
      'asset_bridge_assets',
      'Read-only lookup of supported MetaID Market Bridge (metaid.market/bridge) cross-chain asset pairs (BTC <-> mBTC, MRC-20 <-> MVC FT v3 such as MC and METAID), mint/redeem availability, min/max limits, and default fee rates.',
      {},
      async () => {
        try {
          if (!control.listSupportedAssets) {
            return textResult('Asset bridge asset list lookup is not configured.', true);
          }
          const data = await control.listSupportedAssets();
          if (!data.assetList?.length) {
            return textResult('MetaID Market Bridge currently reports no online asset pairs.');
          }
          return textResult(formatAssetListSummary(data));
        } catch (error) {
          return textResult(`Failed to load supported bridge assets: ${error instanceof Error ? error.message : String(error)}`, true);
        }
      },
    ),
    tool(
      'asset_bridge_quote',
      [
        'Prepare an owner-confirmed MetaID Market Bridge (metaid.market/bridge) quote for the session bot\'s own wallet.',
        'Supports BTC <-> mBTC (MVC; WBTC alias accepted) and MRC-20 <-> MVC MetaContract v3 token pairs (e.g., MC, METAID).',
        'This tool ONLY prepares a quote and never starts or executes a bridge: the owner must click Confirm in the card.',
        'Never claim the bridge started after calling this tool. Include the emitted asset-bridge-card fence verbatim in the visible reply.',
        'Pass on_complete when the owner said what to do after arrival. If no amount was provided, ask for an amount unless the owner clearly meant everything (use "max").',
      ].join(' '),
      {
        asset: z.string().describe('Asset symbol such as BTC/mBTC (or legacy alias WBTC) or an MRC-20 symbol like MC or METAID; leading $ is accepted'),
        from_chain: z.enum(['btc', 'mvc']).describe('Chain the asset currently sits on'),
        amount: z.string().describe('Display-unit amount, or "max" when the owner clearly means everything'),
        on_complete: z.string().optional().describe('Owner instruction to carry out after the bridge completes'),
        btc_fee_rate: z.number().positive().optional().describe('BTC fee rate in sat/vB'),
      },
      async (args: { asset: string; from_chain: 'btc' | 'mvc'; amount: string; on_complete?: string; btc_fee_rate?: number }) => {
        try {
          const metabotId = resolveMetabotId(sessionId);
          if (!metabotId) return textResult('Unable to resolve the session MetaBot.', true);
          const job = await control.createQuote({
            sessionId,
            metabotId,
            asset: args.asset,
            fromChain: args.from_chain,
            amount: args.amount,
            onComplete: args.on_complete ?? null,
            btcFeeRate: args.btc_fee_rate,
          });
          const blockerText = job.blockers.length ? ` Blocked: ${job.blockers.map((item) => item.messageEn).join('; ')}` : '';
          return cardResult(
            `Bridge quote prepared only — not started. ${job.amountDisplay} ${job.symbol} ${job.sourceChain.toUpperCase()} -> ${job.targetChain.toUpperCase()} ${job.targetSymbol}. The owner must click Confirm in this card.${blockerText}`,
            job,
          );
        } catch (error) {
          return textResult(`Failed to prepare bridge quote: ${error instanceof Error ? error.message : String(error)}`, true);
        }
      },
    ),
    tool(
      'asset_bridge_status',
      'Read-only status lookup for built-in MetaID Market Bridge jobs. With job_id returns that job and its asset-bridge-card fence; without job_id lists the session bot\'s last 5 jobs and includes the newest job card fence.',
      { job_id: z.string().optional().describe('Asset bridge job id (ab_...)') },
      async (args: { job_id?: string }) => {
        try {
          const metabotId = resolveMetabotId(sessionId);
          if (!metabotId) return textResult('Unable to resolve the session MetaBot.', true);
          if (args.job_id?.trim()) {
            const job = control.getJob(args.job_id.trim());
            if (!job || job.metabotId !== metabotId) return textResult('Asset bridge job not found for this session bot.', true);
            return cardResult(summarize(job), job);
          }
          const jobs = control.listJobs(metabotId, 5);
          if (!jobs.length) return textResult('No asset bridge jobs found for this session bot.');
          const text = jobs.map(summarize).join('\n');
          return cardResult(text, jobs[0]);
        } catch (error) {
          return textResult(`Failed to read bridge status: ${error instanceof Error ? error.message : String(error)}`, true);
        }
      },
    ),
  ];
}
