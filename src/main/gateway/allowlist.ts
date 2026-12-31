// IPC allowlist data — encodes docs/cloud-mobile/02-ipc-allowlist-v1.md and
// approved change requests through CR-WSE-003, per REQ-A-17.
//
// Every tier/restriction/timeout assignment in the FROZEN sections of this
// file traces to a row of `02`. `02`'s header is itself a rule: "Everything
// not listed as allowed is denied (CHANNEL_NOT_ALLOWED)" — so the channels in
// the final section (added to src/main/preload.ts on/after the 2026-10-14
// inventory that produced `02`) are explicitly denied at tier N pending a
// change request that gives them a real tier in `02`. Denying them
// explicitly instead of letting them fall through to the implicit default
// makes the generator's coverage report exact; it changes no gateway
// behavior, because explicit N and the default deny are the same decision.
//
// Pure data + pure functions only: this module must stay importable from any
// process (gateway, tests, tooling) with no electron or service imports.

export type AllowlistTier = 'P1' | 'P2' | 'N' | 'S' | 'H';

export type RestrictionId =
  | 'R-cwd'
  | 'R-path'
  | 'R-upload'
  | 'R-exec'
  | 'R-cfg'
  | 'R-store'
  | 'R-size';

export interface AllowlistEntry {
  tier: AllowlistTier;
  restrictions?: RestrictionId[];
  timeoutMs?: number;
  note?: string;
}

/** Allowlist version after CR-MARKET-001 (MetaID.Market mobile parity & card IPCs), CR-WSE-008, CR-WSE-006, CR-WSE-007, and CR-WSA-007. */
export const ALLOWLIST_VERSION = '1.6.0';

/** C2 Limits: default invoke timeout. Channel-specific overrides live on entries. */
export const DEFAULT_INVOKE_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Invoke channels — section "Cowork (68)" of `02`.
// ---------------------------------------------------------------------------

const COWORK_INVOKE: Record<string, AllowlistEntry> = {
  'cowork:session:start': { tier: 'P1', restrictions: ['R-cwd'], note: '`02`: R-cwd. `permissionMode` allowed.' },
  'cowork:session:continue': { tier: 'P1' },
  'cowork:session:submitInput': { tier: 'P1' },
  'cowork:session:stop': { tier: 'P1' },
  'cowork:session:stopTask': { tier: 'P1' },
  'cowork:session:get': { tier: 'P1' },
  'cowork:session:getMessagesPage': { tier: 'P1' },
  'cowork:session:list': { tier: 'P1' },
  'cowork:session:listArchived': { tier: 'P1' },
  'cowork:session:getSubagents': { tier: 'P1' },
  'cowork:session:getSubagentMessages': { tier: 'P1' },
  'cowork:session:rename': { tier: 'P1' },
  'cowork:session:pin': { tier: 'P1' },
  'cowork:session:archive': { tier: 'P1' },
  'cowork:session:unarchive': { tier: 'P1' },
  'cowork:session:fork': { tier: 'P1' },
  'cowork:session:rewind': { tier: 'P1' },
  'cowork:session:compact': { tier: 'P1' },
  'cowork:session:closeChapter': { tier: 'P1', note: 'Studio chapter close (Phase 1 slice 2): idle-time LLM chapter card + native compactNow + next chapter. Same surface family/tier as cowork:session:compact.' },
  'cowork:session:clearError': { tier: 'P1' },
  'cowork:session:setModel': { tier: 'P1' },
  'cowork:session:setEffort': { tier: 'P1' },
  'cowork:session:setGoal': { tier: 'P1' },
  'cowork:session:setPermissionMode': { tier: 'P1' },
  'cowork:session:getAutoApproveTools': { tier: 'P1' },
  'cowork:session:addAutoApproveTool': { tier: 'P1' },
  'cowork:session:removeAutoApproveTool': { tier: 'P1' },
  'cowork:session:createGreeting': { tier: 'P1' },
  'cowork:session:listMetabotAvatars': { tier: 'P1' },
  'cowork:session:foldOverride': { tier: 'P1' },
  'cowork:session:setFollowUp': { tier: 'P1' },
  'cowork:session:backgroundTask': { tier: 'P1' },
  'cowork:session:listFeedback': { tier: 'P1' },
  'cowork:message:setFeedback': { tier: 'P1' },
  'cowork:session:readLocalImage': { tier: 'P1', restrictions: ['R-path'], note: '`02`: R-path.' },
  'cowork:stream:liveContent': { tier: 'P1', note: '`02`: used by reconnect resync.' },
  'cowork:permission:respond': { tier: 'P1' },
  'cowork:stageInteraction:answer': { tier: 'P1', note: 'Live Stage card click relayed by the Bot Browser shell bridge; main re-validates requestId + single-use token.' },
  'cowork:permission:listPending': { tier: 'P1', note: '`02`: pending-permission resync after a reconnect or renderer reload; read-only.' },
  'cowork:plan-mode:get': { tier: 'P1' },
  'cowork:plan-mode:set': { tier: 'P1' },
  'cowork:config:get': { tier: 'P1' },
  'cowork:config:set': { tier: 'P1', restrictions: ['R-cfg'], note: '`02`: R-cfg.' },
  'cowork:getDelegationInfo': { tier: 'P1' },
  'cowork:isDelegationBlocking': { tier: 'P1' },
  'cowork:session:ensureA2A': { tier: 'P2', note: '`02`: private chat between Bots.' },
  'cowork:session:sendOwnerA2AMessage': { tier: 'P2', note: '`02`: private chat between Bots.' },
  'cowork:session:queueA2AGuidance': { tier: 'P2', note: '`02`: private chat between Bots.' },
  'cowork:session:endA2APrivateChat': { tier: 'P2', note: '`02`: private chat between Bots.' },
  'cowork:session:getA2AEpisodes': { tier: 'P2' },
  'cowork:session:getA2AHistoryPage': { tier: 'P2' },
  'cowork:session:resendA2ADeliveryArtifact': { tier: 'P2' },
  'cowork:session:refreshPeerProfile': { tier: 'P2' },
  'cowork:session:processServiceRefund': { tier: 'P2', note: '`02`: Gig Square refunds.' },
  'cowork:memory:listEntries': { tier: 'P2' },
  'cowork:memory:createEntry': { tier: 'P2' },
  'cowork:memory:updateEntry': { tier: 'P2' },
  'cowork:memory:deleteEntry': { tier: 'P2' },
  'cowork:memory:unarchiveEntry': { tier: 'P2' },
  'cowork:memory:listScopes': { tier: 'P2' },
  'cowork:memory:getSessionScope': { tier: 'P2' },
  'cowork:memory:getStats': { tier: 'P2' },
  'cowork:memory:getPolicy': { tier: 'P2' },
  'cowork:memory:setPolicy': { tier: 'P2' },
  'cowork:memory:deletePolicy': { tier: 'P2' },
  'cowork:session:exportTranscript': { tier: 'N', note: '`02`: opens a save dialog; a mobile export facade can come later.' },
  'cowork:session:exportResultImage': { tier: 'N', note: '`02`: captures the desktop window.' },
  'cowork:session:captureImageChunk': { tier: 'N', note: '`02`: captures the desktop window.' },
  'cowork:session:saveResultImage': { tier: 'N', note: '`02`: desktop save flow.' },
  'cowork:htmlReport:exportImage': { tier: 'N', note: '`02`: hidden-window capture plus a desktop save dialog.' },
  'cowork:metafile:download': { tier: 'N', note: '`02`: opens a save dialog; the phone opens the public metafile URL instead.' },
  'cowork:sandbox:install': { tier: 'N', note: '`02`: sandbox execution is disabled in server mode.' },
  'cowork:sandbox:status': { tier: 'N', note: '`02`: sandbox execution is disabled in server mode.' },
  // Studio left-panel worker-status poll (desktop surface only); not in `02`
  // v1.0.0 — denied by default-deny pending a change request.
  'longtermTask:deliveryHistory': { tier: 'N', note: 'Desktop-only delivery evidence.' },
  'activityCenter:read': { tier: 'N', note: 'Desktop-only process details and local logs.' },
  'longtermTask:eventPage': { tier: 'N', note: 'Desktop-only task history browser.' },
  'cowork:studio:getChatHistory': { tier: 'N', note: 'Private desktop Twin history. No gateway access.' },
  'cowork:studio:openDelegations': { tier: 'N', note: 'Studio panel worker-status row; desktop-only surface, not in `02` v1.0.0 — denied by default-deny pending a change request.' },
};

// ---------------------------------------------------------------------------
// Invoke channels — section "MetaBots and Identity" of `02`.
// ---------------------------------------------------------------------------

const IDENTITY_INVOKE: Record<string, AllowlistEntry> = {
  'metabot:list': { tier: 'P1' },
  'metabot:get': { tier: 'P1' },
  'metabot:checkNameExists': { tier: 'P1' },
  'metabot:create': { tier: 'P1' },
  'metabot:update': { tier: 'P1' },
  'metabot:setEnabled': { tier: 'P1' },
  'metabot:getSetting': { tier: 'P1' },
  'metabot:setSetting': { tier: 'P1' },
  'paymentInfo:get': { tier: 'P1', note: 'reads the user\'s own encrypted payment receiving info (AES-GCM at rest, no funds).' },
  'paymentInfo:save': { tier: 'P1', note: 'writes the user\'s own encrypted payment receiving info (no funds).' },
  'paymentInfo:clear': { tier: 'P1', note: 'clears the user\'s own encrypted payment receiving info (no funds).' },
  'idbots:getMetaBots': { tier: 'P1' },
  'idbots:addMetaBot': { tier: 'P1' },
  'idbots:deleteMetaBot': { tier: 'P1' },
  'idbots:syncMetaBot': { tier: 'P1' },
  'idbots:syncMetaBotEditChanges': { tier: 'P1' },
  'idbots:resumeMetabotSetup': { tier: 'P1' },
  'idbots:createMetaBotOnChain': { tier: 'P1', timeoutMs: 300_000, note: '`02`/C2 Limits: timeout 300 s.' },
  'idbots:getAddressBalance': { tier: 'P1' },
  'idbots:getMetabotWalletAssets': { tier: 'P1' },
  'idbots:getMetabotNfts': { tier: 'P1' },
  'idbots:healNftCard': { tier: 'P1', note: 're-resolves one NFT card artwork URL (read + local cache update, no funds).' },
  'idbots:getNftCaRegistry': { tier: 'P1', note: 'reads the IDBots official NFT-avatar CA registry pin (read + local cache, no funds).' },
  'idbots:getOfficialSkillsStatus': { tier: 'P1' },
  'idbots:getCommunitySkillsStatus': { tier: 'P1' },
  'idbots:installOfficialSkill': { tier: 'P1' },
  'idbots:syncAllOfficialSkills': { tier: 'P1' },
  'idbots:uploadMetabotHomepageFile': { tier: 'P2', restrictions: ['R-size'], note: '`02`: P2-R, R-size.' },
  'idbots:getListenerConfig': { tier: 'P2', note: '`02`: server mode keeps the listener running by default (REQ-A-8).' },
  'idbots:getListenerStatus': { tier: 'P2', note: '`02`: server mode keeps the listener running by default (REQ-A-8).' },
  'idbots:startMetaWebListener': { tier: 'P2', note: '`02`: server mode keeps the listener running by default (REQ-A-8).' },
  'idbots:toggleListener': { tier: 'P2', note: '`02`: server mode keeps the listener running by default (REQ-A-8).' },
  'idbots:assignGroupChatTask': { tier: 'P2' },
  'idbots:buildTransferPreview': { tier: 'P2', note: '`02`: read-only preview.' },
  'idbots:estimateMaxBtcTransfer': { tier: 'P2', note: '`02`: read-only max BTC transfer estimate.' },
  'idbots:buildTokenTransferPreview': { tier: 'P2', note: '`02`: read-only preview.' },
  'idbots:getTransferFeeSummary': { tier: 'P2', note: '`02`: read-only preview.' },
  'idbots:getTokenTransferFeeSummary': { tier: 'P2', note: '`02`: read-only preview.' },
  'idbots:executeTransfer': { tier: 'N', note: '`02`: moving funds out of custodial wallets needs SMS re-verification; later release.' },
  'idbots:executeTokenTransfer': { tier: 'N', note: '`02`: moving funds out of custodial wallets needs SMS re-verification; later release.' },
  'idbots:transferMetabotMvcNft': { tier: 'N', note: '`02`: moving funds out of custodial wallets needs SMS re-verification; later release.' },
  'idbots:transferMetabotMrc721': { tier: 'N', note: '`02`: moving funds out of custodial wallets needs SMS re-verification; later release.' },
  'idbots:sellMrc721Listing': { tier: 'N', note: '`02`: MRC-721 atomic-swap listing from the desktop MetaBot NFT wallet; moving funds out of custodial wallets needs SMS re-verification; later release.' },
  'idbots:buyMrc721Listing': { tier: 'N', note: '`02`: MRC-721 atomic-swap purchase from the desktop MetaBot NFT wallet; moving funds out of custodial wallets needs SMS re-verification; later release.' },
  'idbots:listMrc721SellOrders': { tier: 'P1', note: '`02` v1.0.1 (CR-WSA-001): MRC-721 sell-order records of the desktop MetaBot NFT wallet (read + per-order re-verify, no funds); split from the trade channels.' },
  'idbots:verifyMrc721Listing': { tier: 'P1', note: '`02` v1.0.1 (CR-WSA-001): read-only pre-buy MRC-721 listing check (indexer/node reads, no funds); split from the trade channels.' },
  'idbots:cancelMrc721Listing': { tier: 'N', note: 'Desktop-only MRC-721 V2.1 on-chain contract listing cancellation; denied on mobile gateway.' },
  'idbots:refundMrc721FtSwap': { tier: 'N', note: 'Desktop-only MRC-721 V2.1 FT deposit recovery transaction; denied on mobile gateway.' },
  'idbots:getMetaBotMnemonic': { tier: 'H', note: '`02`: C2 sensitive route only, never over the WebSocket.' },
  'idbots:restoreMetaBotFromMnemonic': { tier: 'N', note: '`02`: mnemonic input over the socket; later release.' },
  'userIdentity:get': { tier: 'P1' },
  'userIdentity:getNfts': { tier: 'P1', note: 'CR-WSA-004: read-only MRC-721 holdings of the signed-in user wallet; no keys or fund movement.' },
  'social:getPairRelationship': { tier: 'P1', note: '`S5`: friend badge pair state; read-only, cached.' },
  'userIdentity:updateName': { tier: 'P1' },
  'userIdentity:updateAvatar': { tier: 'P1' },
  'userIdentity:retryChainSync': { tier: 'P1' },
  'userIdentity:retrySubsidy': { tier: 'P1' },
  'userIdentity:revealMnemonic': { tier: 'H', note: '`02`: C2 sensitive route only, never over the WebSocket.' },
  'userIdentity:create': { tier: 'N', note: '`02`: server bootstrap creates the identity.' },
  'userIdentity:import': { tier: 'N', note: '`02`: account changes go through the control plane.' },
  'userIdentity:getExternalSignChallenge': { tier: 'N', note: 'Desktop account import challenge, scoped to the requesting renderer.' },
  'userIdentity:importWatchOnly': { tier: 'N', note: '`02`: account changes go through the control plane.' },
  'userIdentity:logout': { tier: 'N', note: '`02`: account changes go through the control plane.' },
  'metaid:getUserInfo': { tier: 'P1' },
  'metaid:resolveAvatarSource': { tier: 'P1' },
  'metaid:contacts:list': { tier: 'P2' },
  'metaid:contacts:detail': { tier: 'P2' },
  'metaid:knowledge:list': { tier: 'P2' },
  'metaid:knowledge:update': { tier: 'P2' },
  'metaid:knowledge:archive': { tier: 'P2' },
  'metaid:knowledge:delete': { tier: 'P2' },
};

// ---------------------------------------------------------------------------
// Invoke channels — sections "Skills", "Tasks", "Billing" of `02`.
// ---------------------------------------------------------------------------

const SKILLS_TASKS_BILLING_INVOKE: Record<string, AllowlistEntry> = {
  'skills:list': { tier: 'P1' },
  'skills:getConfig': { tier: 'P1' },
  'skills:setConfig': { tier: 'P1' },
  'skills:setEnabled': { tier: 'P1' },
  'skills:setScope': { tier: 'P1' },
  'skills:getAssignmentInfo': { tier: 'P1' },
  'skills:autoRoutingPrompt': { tier: 'P1' },
  'skills:getRoot': { tier: 'P1' },
  'skills:listMissing': { tier: 'P1' },
  'skills:forgetMissing': { tier: 'P1' },
  'skills:delete': { tier: 'P2' },
  'skills:testEmailConnectivity': { tier: 'P2' },
  'skills:download': { tier: 'N', note: '`02`: installs code from an arbitrary URL; official skills use idbots:installOfficialSkill.' },
  'scheduledTask:list': { tier: 'P1' },
  'scheduledTask:get': { tier: 'P1' },
  'scheduledTask:delete': { tier: 'P1' },
  'scheduledTask:toggle': { tier: 'P1' },
  'scheduledTask:runManually': { tier: 'P1' },
  'scheduledTask:stop': { tier: 'P1' },
  'scheduledTask:listRuns': { tier: 'P1' },
  'scheduledTask:countRuns': { tier: 'P1' },
  'scheduledTask:listAllRuns': { tier: 'P1' },
  'scheduledTask:create': { tier: 'P1', restrictions: ['R-cwd', 'R-exec'], note: '`02`: P1-R, R-cwd on `workingDirectory`; R-exec.' },
  'scheduledTask:update': { tier: 'P1', restrictions: ['R-cwd', 'R-exec'], note: '`02`: P1-R, R-cwd on `workingDirectory`; R-exec.' },
  'metatask:board': { tier: 'P2' },
  'metatask:get': { tier: 'P2' },
  'metatask:refresh': { tier: 'P2' },
  'traffic:ensureAccount': { tier: 'P1' },
  'traffic:getAccount': { tier: 'P1' },
  'traffic:bindAllBots': { tier: 'P1' },
  'traffic:getBalance': { tier: 'P1' },
  'traffic:getLedger': { tier: 'P1' },
  'traffic:getLocalJournal': { tier: 'P1' },
  'traffic:getDailyUsage': { tier: 'P1' },
  'traffic:getUsageSummary': { tier: 'P1' },
  'traffic:getPricing': { tier: 'P1' },
  'traffic:getRechargeGateway': { tier: 'P1' },
  'traffic:createRechargeOrder': { tier: 'P1' },
  'traffic:getRechargeOrder': { tier: 'P1' },
  'traffic:getFreeGrantCampaignStatus': { tier: 'P1' },
  'traffic:claimFreeGrant': { tier: 'P1' },
  'traffic:redeemCode': { tier: 'P1' },
  'traffic:getSettings': { tier: 'P1' },
  'traffic:mockConfirmRechargeOrder': { tier: 'P1', note: '`02`: staging only — denied when the tenant points at production Metaso.' },
  'traffic:setSettings': { tier: 'N', note: '`02`: the server sets traffic sponsorship at bootstrap.' },
  'llmRelay:getQuota': { tier: 'P1' },
  'llmRelay:bootstrap': { tier: 'N', note: '`02`: server bootstrap owns the relay key and base URL.' },
  'llmRelay:setApiBase': { tier: 'N', note: '`02`: server bootstrap owns the relay key and base URL.' },
  'llmRelay:getQuotaNudgeState': { tier: 'P1', note: '`02`: pure UI state for the free-quota nudge banner.' },
  'llmRelay:dismissQuotaNudge': { tier: 'P1', note: '`02`: pure UI state for the free-quota nudge banner.' },
  'brainSwitch:switchFreeBrainsTo': { tier: 'N', note: '`02`: server-side quota rescue owns brain routing; the channel rebinds the global default route and bot brains.' },
  'feeRates:getTiers': { tier: 'P1' },
  'feeRates:getSelected': { tier: 'P1' },
  'feeRates:select': { tier: 'P1' },
  'feeRates:refresh': { tier: 'P1' },
  'deepseek:getBalance': { tier: 'N', note: '`02`: bring-your-own-key feature, later release.' },
};

// ---------------------------------------------------------------------------
// Invoke channels — sections "Gig Square and Discovery", "Background
// Features, Knowledge, IM, Backup", "App, Config, and Utilities" of `02`.
// ---------------------------------------------------------------------------

const FEATURES_UTIL_INVOKE: Record<string, AllowlistEntry> = {
  'providerDiscovery:getOnlineBots': { tier: 'P2' },
  'providerDiscovery:getOnlineServices': { tier: 'P2' },
  'providerDiscovery:getSnapshot': { tier: 'P2' },
  'openTeamCollab:list': { tier: 'P2' },
  'openTeamCollab:listGuestInvites': { tier: 'P2' },
  'openTeamCollab:listMessages': { tier: 'P2' },
  'openTeamCollab:getMembers': { tier: 'P2', note: 'read-only member roster for one collab (renderer sidebar).' },
  'metawebStudy:list': { tier: 'P2' },
  'dream:getStatus': { tier: 'P2' },
  'dream:listRuns': { tier: 'P2' },
  'dream:listDailySummaries': { tier: 'P2' },
  'dream:listCapabilityDrafts': { tier: 'P2' },
  'dream:listTelemetryDaily': { tier: 'P2' },
  'dream:runNow': { tier: 'P2' },
  'surf:listRuns': { tier: 'P1', note: 'CR-WSE-003: mobile Surf run history and running-state recovery.' },
  'surf:runNow': { tier: 'P1', note: 'CR-WSE-003: explicit owner-triggered run on the existing tenant Surf service.' },
  'surf:listRunsByDay': { tier: 'P1', note: 'CR-WSE-003: read-only half-open UTC-day report query.' },
  'surf:listRunDays': { tier: 'P1', note: 'CR-WSE-003: read-only distinct report-day list.' },
  'memoryHygiene:get': { tier: 'P2' },
  'memoryHygiene:setConfig': { tier: 'P2' },
  'memoryHygiene:runNow': { tier: 'P2' },
  'knowledgeBase:list': { tier: 'P2' },
  'knowledgeBase:create': { tier: 'P2' },
  'knowledgeBase:update': { tier: 'P2' },
  'knowledgeBase:remove': { tier: 'P2' },
  'knowledgeBase:learn': { tier: 'P2' },
  'knowledgeBase:importFiles': { tier: 'P2', restrictions: ['R-upload'], note: '`02`: P2-R, R-upload.' },
  'knowledgeBase:openDir': { tier: 'N', note: '`02`: opens a desktop folder.' },
  'im:config:get': { tier: 'P2', note: '`02`: answer permission requests through Feishu/DingTalk while the phone is closed.' },
  'im:config:set': { tier: 'P2', note: '`02`: answer permission requests through Feishu/DingTalk while the phone is closed.' },
  'im:status:get': { tier: 'P2', note: '`02`: answer permission requests through Feishu/DingTalk while the phone is closed.' },
  'im:gateway:start': { tier: 'P2', note: '`02`: answer permission requests through Feishu/DingTalk while the phone is closed.' },
  'im:gateway:stop': { tier: 'P2', note: '`02`: answer permission requests through Feishu/DingTalk while the phone is closed.' },
  'im:gateway:test': { tier: 'P2', note: '`02`: answer permission requests through Feishu/DingTalk while the phone is closed.' },
  'im:weixin:login:start': { tier: 'P2' },
  'im:weixin:login:cancel': { tier: 'P2' },
  'im:weixin:credentials:check': { tier: 'P2' },
  // QQ: the QR payload and AppID are identifiers; the AppSecret is accepted only
  // on the write path and is stored 0600, never readable back over IPC.
  'im:qq:login:start': { tier: 'P2' },
  'im:qq:login:cancel': { tier: 'P2' },
  'im:qq:credentials:check': { tier: 'P2' },
  'im:qq:credentials:set': { tier: 'P2', note: 'write-only AppSecret; no read-back channel exists.' },
  // QQ group candidates: the ids of groups that messaged the bot while NOT
  // allowlisted. These are channel state (ids, timestamps, an optional group
  // name) — reading them grants nothing, and none of these channels can add a
  // group to the allowlist: that still goes through the existing
  // `im:config:set` path, which requires the full QQ config object.
  'im:qq:groups:candidates:list': { tier: 'P2', note: 'read-only: recorded group ids + counters; no secret.' },
  'im:qq:groups:candidates:dismiss': { tier: 'P2', note: 'marks a candidate ignored; never grants access.' },
  'im:qq:groups:candidates:restore': { tier: 'P2', note: 'undoes an ignore; never grants access.' },
  'im:qq:groups:candidates:name': { tier: 'P2', note: 'optional platform name lookup; returns nameStatus, never invents a name.' },
  'chainBackup:getState': { tier: 'P1', note: 'CR-WSE-006: mobile chain backup status.' },
  'chainBackup:backup': { tier: 'P1', timeoutMs: 900_000, note: 'CR-WSE-006 / C2 Limits: timeout 900 s. Fire-and-forget since CR-WSE-007: accepts the run and returns immediately.' },
  'chainBackup:status': { tier: 'P1', note: 'CR-WSE-007: read-only snapshot of the main-process backup run owner (running/source/lastProgress/lastResult/lastError).' },
  'chainBackup:restore': { tier: 'P1', timeoutMs: 900_000, note: 'CR-WSE-006 / C2 Limits: timeout 900 s.' },
  'gigSquare:sendOrder': { tier: 'P2', timeoutMs: 300_000, note: '`02`/C2 Limits: timeout 300 s; exact entry so the timeout rides the channel.' },
  'app:getVersion': { tier: 'P1' },
  'app:getSystemLocale': { tier: 'P1' },
  'store:get': { tier: 'P1', restrictions: ['R-store'], note: '`02`: P1-R, R-store (only key `app_config`, apiKey redacted).' },
  'store:set': { tier: 'P1', restrictions: ['R-store'], note: '`02`: P1-R, R-store (only key `app_config`, redacted-key preservation, relay route pinned).' },
  'store:remove': { tier: 'P1', restrictions: ['R-store'], note: '`02`: P1-R, R-store (`remove` is rejected by R-store).' },
  'get-api-config': { tier: 'P1', note: '`02`: read and connection test only.' },
  'check-api-config': { tier: 'P1', note: '`02`: read and connection test only.' },
  'save-api-config': { tier: 'N', note: '`02`: provider management is not on the phone in v1.' },
  'generate-session-title': { tier: 'P1' },
  'fs:readTextFile': { tier: 'P1', restrictions: ['R-path'], note: '`02`: P1-R, R-path.' },
  'startup:rendererInitialized': { tier: 'S', note: '`02`: the mobile shim answers locally; the gateway denies it (REQ-A-2).' },
  'get-recent-cwds': { tier: 'S', note: '`02`: the mobile shim returns [].' },
  'window:isMaximized': { tier: 'S', note: '`02`: the mobile shim returns false.' },
  'dialog:selectFile': { tier: 'S', note: '`02`: shim opens the phone picker and uploads through C2.' },
  'dialog:selectDirectory': { tier: 'S', note: '`02`: shim returns a cancelled result.' },
  'dialog:saveInlineFile': { tier: 'S', note: '`02`: shim returns a cancelled result.' },
  'shell:openExternal': { tier: 'S', note: '`02`: shim opens http(s) URLs in the phone browser.' },
  'shell:openPath': { tier: 'S', note: '`02`: shim converts a /data path to a signed URL and opens it.' },
  'shell:showItemInFolder': { tier: 'S', note: '`02`: shim converts a /data path to a signed URL and opens it.' },
  'shell:openWith': { tier: 'S', note: '`02`: shim converts a /data path to a signed URL and opens it.' },
  'shell:getOpenWithApps': { tier: 'S', note: '`02`: shim converts a /data path to a signed URL and opens it.' },
  'shell:chooseOpenWithApp': { tier: 'S', note: '`02`: shim converts a /data path to a signed URL and opens it.' },
  'api:fetch': { tier: 'N', note: '`02`: generic outbound HTTP proxy.' },
  'api:stream': { tier: 'N', note: '`02`: generic outbound HTTP proxy.' },
  'api:stream:cancel': { tier: 'N', note: '`02`: generic outbound HTTP proxy.' },
  'app:getAutoLaunch': { tier: 'N', note: '`02`: desktop-only.' },
  'app:setAutoLaunch': { tier: 'N', note: '`02`: desktop-only.' },
  'app:getExperimentalAutomation': { tier: 'P1', note: 'CR-WSE-003: read the cloud automation gate; never implies control of the phone or desktop.' },
  'app:setExperimentalAutomation': { tier: 'P1', note: 'CR-WSE-003: explicit owner change of the cloud automation gate.' },
  'studioLiveStage:get': { tier: 'N', note: 'Studio Live Stage settings; desktop-only.' },
  'studioLiveStage:set': { tier: 'N', note: 'Studio Live Stage settings; desktop-only.' },
  'studio:liveStage:getStageEntry': { tier: 'N', note: 'Persistent Live Stage entry URI for draft prewarm; desktop-only.' },
  'studio:liveStage:showSession': { tier: 'N', note: 'Reveal an existing Studio session on its Live Stage; desktop-only.' },
  'studio:liveStage:prepareDraft': { tier: 'N', note: 'Patch the prewarmed draft tab with bot identity; desktop-only.' },
  'app:getDataDirectory': { tier: 'N', note: 'feat/legacy-data-recovery ②: desktop Settings page data-directory visibility; desktop-only.' },
  'dailyReport:runNow': { tier: 'P1', note: 'CR-WSE-003: existing tenant Twin report pipeline, preserving experimental/per-Twin gates and result session.' },
};

// ---------------------------------------------------------------------------
// Invoke channels — "New Channels Added by WS-A" table of `02` (REQ-A-24).
// ---------------------------------------------------------------------------

const WS_A_NEW_INVOKE: Record<string, AllowlistEntry> = {
  'gateway:file:sign': { tier: 'P1', restrictions: ['R-path'], note: '`02`: C2 File Download; R-path.' },
  'mobile:permission:listPending': { tier: 'P1' },
  'mobile:bootstrap:status': { tier: 'P1' },
  'mobile:bootstrap:snapshot': { tier: 'P1', note: 'Read-only single-RTT cold-start snapshot (redacted app_config, metabots, skills, cowork config, sessions, active session, pending permissions, unread count).' },
  'mobile:location:update': { tier: 'P1', note: 'Mobile client reports device geolocation fix, permission state, preference, and IANA timezone.' },
  'mobile:location:getStatus': { tier: 'P1', note: 'Read current mobile location status and resolved city summary for Settings > General.' },
  'mobile:location:respond': { tier: 'P1', note: 'Mobile client replies to an on-demand mobile:location:request pull.' },
  'notification:list': { tier: 'P1', note: 'CR-WSE-002: durable mobile inbox and deep links.' },
  'notification:get': { tier: 'P1', note: 'CR-WSE-002: durable mobile inbox and deep links.' },
  'notification:getUnreadCount': { tier: 'P1', note: 'CR-WSE-002: durable mobile inbox and deep links.' },
  'notification:markRead': { tier: 'P1', note: 'CR-WSE-002: durable mobile inbox and deep links.' },
  'notification:markAllRead': { tier: 'P1', note: 'CR-WSE-002: durable mobile inbox and deep links.' },
  'bundle:getPlans': { tier: 'P1' },
  'bundle:createOrder': { tier: 'P1' },
  'bundle:getOrder': { tier: 'P1' },
  'bundle:getMeters': { tier: 'P1' },
  // S9 ME points (mobile): /v1/me/* runs in the main process behind the local
  // identity signature; the mobile app only receives the envelopes. Registered
  // in `02` by CR-WSA-002 (retroactive — the slices predate the rows).
  'me:getPlans': { tier: 'P1' },
  'me:getRates': { tier: 'P1' },
  'me:getTopupPackages': { tier: 'P1' },
  'me:getBalance': { tier: 'P1' },
  'me:getSubscription': { tier: 'P1' },
  'me:getHistory': { tier: 'P1' },
  'me:submitTopupOrder': { tier: 'P1' },
  // S9-A: the subscription order endpoint (桌面切片先落；mobile 后续接同一通道).
  'me:subscriptionOrder': { tier: 'P1' },
  'me:getTopupOrders': { tier: 'P1' },
  'me:getPaymentInfo': { tier: 'P1' },
  'me:getSubscriptionOrders': { tier: 'P1' },
  // Explicit deny (CR-WSA-002): the native voucher picker dialog is
  // desktop-only; mobile uses the photo upload + remark path.
  'me:pickVoucher': { tier: 'N' },
};

// ---------------------------------------------------------------------------
// Invoke channels present in src/main/preload.ts but NOT listed anywhere in
// `02` v1.0.0. They entered the preload on/after the 2026-10-14 inventory
// that produced `02` (git log: preference/jevRelay 2026-10-14, store:getStrict
// and cowork:session:prewarmTurnSlot 2026-10-16). `02` is frozen, so these
// tiers cannot be invented here; `02`'s default-deny rule ("Everything not
// listed as allowed is denied") makes them N until a change request adds them
// to `02`. Tracked as a change-request finding in the T2 delivery note.
// ---------------------------------------------------------------------------

const POST_FREEZE_INVOKE: Record<string, AllowlistEntry> = {
  'store:getStrict': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-16); denied by `02` default-deny pending a change request.' },
  'cowork:session:prewarmTurnSlot': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-16); denied by `02` default-deny pending a change request.' },
  'jevRelay:resolveCredentials': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-14); denied by `02` default-deny pending a change request.' },
  'preference:listRounds': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-14); denied by `02` default-deny pending a change request.' },
  'preference:roundStatus': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-14); denied by `02` default-deny pending a change request.' },
  'preference:commit': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-14); denied by `02` default-deny pending a change request.' },
  'preference:telemetry': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-14); denied by `02` default-deny pending a change request.' },
  'preference:refresh': { tier: 'N', note: 'Not in `02` v1.0.0 (preload addition of 2026-10-14); denied by `02` default-deny pending a change request.' },
  'standingPages:create': { tier: 'N', note: 'Not in `02` v1.0.0; denied by `02` default-deny pending a change request.' },
  'standingPages:list': { tier: 'N', note: 'Not in `02` v1.0.0; denied by `02` default-deny pending a change request.' },
  'standingPages:remove': { tier: 'N', note: 'Not in `02` v1.0.0; denied by `02` default-deny pending a change request.' },
  'standingPages:restore': { tier: 'N', note: 'Not in `02` v1.0.0; denied by `02` default-deny pending a change request.' },
  'updateNotification:resolveFirstInstallVersion': { tier: 'N', note: 'Not in `02` v1.0.0 (desktop-only announcement system, 2026-10-26); denied by `02` default-deny pending a change request.' },
  'updateNotification:getFirstInstallVersion': { tier: 'N', note: 'Not in `02` v1.0.0 (desktop-only announcement system, 2026-10-26); denied by `02` default-deny pending a change request.' },
  'updateNotification:setFirstInstallVersion': { tier: 'N', note: 'Not in `02` v1.0.0 (desktop-only announcement system, 2026-10-26); denied by `02` default-deny pending a change request.' },
  'updateNotification:hasViewed': { tier: 'N', note: 'Not in `02` v1.0.0 (desktop-only announcement system, 2026-10-26); denied by `02` default-deny pending a change request.' },
  'updateNotification:markAsViewed': { tier: 'N', note: 'Not in `02` v1.0.0 (desktop-only announcement system, 2026-10-26); denied by `02` default-deny pending a change request.' },
  'updateNotification:shouldForceShow': { tier: 'N', note: 'Not in `02` v1.0.0 (desktop-only announcement system, 2026-10-26); denied by `02` default-deny pending a change request.' },
  'me:getPointsSettings': { tier: 'P1', note: 'CR-WSA-003: read the identity ME persistent-deduction preference.' },
  'me:setPointsSettings': { tier: 'P1', note: 'CR-WSA-003: update the identity ME persistent-deduction preference; main-process boolean validation.' },
  'fs:inlineHtmlImages': { tier: 'N', note: 'Not in `02` v1.0.1 (desktop-only local-image inlining for rendered HTML reports, 2026-11-09); denied by `02` default-deny pending a change request — the mobile renderer degrades to the document as written.' },
  'traffic:getMeBillingStatus': { tier: 'P1', note: 'CR-WSA-003: read-only ME traffic capability and spendable balance; never enables billing by itself.' },
  'traffic:getSponsorOrders': { tier: 'N', note: 'Not in `02` v1.0.1 (desktop per-order traffic history for ME credits billing, 2026-11-09); denied by `02` default-deny pending a change request.' },
  'cowork:session:listPeerAvatars': { tier: 'N', note: 'Not in `02` v1.0.1 (desktop peer-avatar deduplication channel, 2026-11-14); mobile gateway receives peerAvatar inline via cowork:session:list.' },
  'cowork:session:getSummary': { tier: 'N', note: 'Not in `02` v1.0.1 (desktop single-session summary delta channel, 2026-11-14); mobile gateway uses cowork:session:list.' },
  'goodsTrade:getBuyerBalance': { tier: 'P1', note: 'WS-D digital goods ME trade balance read.' },
  'goodsTrade:getContractBuyerPreview': { tier: 'P1', note: 'MRC-721 V2.1 read-only contract ask + buyer SPACE/FT balance preview.' },
  'goodsTrade:buyWithMe': { tier: 'N', note: 'Desktop-only local MetaBot ME escrow purchase confirmation modal; denied on mobile gateway.' },
  'goodsTrade:buyWithContract': { tier: 'N', note: 'Desktop-only local MetaBot on-chain MRC-721 contract swap purchase modal; denied on mobile gateway.' },
  'ftTrade:mandateRespond': { tier: 'P1', note: 'WS-1 / CR-MARKET-001: FT single-tap mandate confirmation response.' },
  'ftTrade:listPendingMandates': { tier: 'P1', note: 'CR-MARKET-001: read-only resync of active unexpired FT mandate prompts after mobile reconnect.' },
  'ftTrade:getBatchProgress': { tier: 'P1', note: 'WS-1 / CR-MARKET-001: FT multi-lot batch order progress read.' },
  'ftTrade:cancelBatchOrders': { tier: 'P1', note: 'WS-1 / CR-MARKET-001: FT batch remaining active orders cancellation.' },
  // CR-WSE-008 (2026-12-29): the Octopus asset-bridge card joins the mobile
  // confirmation surface family of `ftTrade:mandateRespond` — one owner tap
  // confirming an already-priced card. The four channels only operate an
  // EXISTING job: `confirm` is refused by the service state machine unless
  // the job is in `quote` state (fees are re-checked before any signing and
  // fee drift returns the job to `quote` with no funds moved), `refreshQuote`
  // re-prices the same job without moving funds, `cancel` only prevents
  // movement, and `get` is a read. Quote CREATION stays a desktop-side
  // bot-tool flow (`asset_bridge_quote`) with no IPC channel at all, so the
  // mobile surface cannot open a new bridge commitment — only settle or drop
  // one the owner-facing quote flow already produced.
  'assetBridge:get': { tier: 'P1', note: 'CR-WSE-008: read one bridge job view for the chat card snapshot.' },
  'assetBridge:confirm': { tier: 'P1', note: 'CR-WSE-008: owner tap confirms an existing quote-state bridge job; signing stays desktop-side and the quote state machine gates it.' },
  'assetBridge:cancel': { tier: 'P1', note: 'CR-WSE-008: cancel an unconfirmed bridge quote; prevents funds movement.' },
  'assetBridge:refreshQuote': { tier: 'P1', note: 'CR-WSE-008: re-price the same bridge job after expiry or fee drift; no funds move.' },
  'assetBridge:list': { tier: 'P1', note: 'CR-MARKET-001: read-only list of recent bridge jobs for asset-bridge-history-card.' },
  'assetBridge:setFocusedSession': { tier: 'N', note: 'Desktop renderer focus tracking for bridge toasts; meaningless on mobile. Explicit N under CR-WSE-008 so gateway coverage stays exact.' },
  'marketTrigger:list': { tier: 'P1', note: 'CR-MARKET-001: read-only list of price-monitor alerts and conditional orders.' },
  'marketTrigger:get': { tier: 'P1', note: 'CR-MARKET-001: read-only lookup of one price-monitor/conditional trigger.' },
  'marketTrigger:cancel': { tier: 'P1', note: 'CR-MARKET-001: owner cancels an active trigger and revokes its bound mandate; prevents funds movement.' },
  'marketTrigger:pause': { tier: 'P1', note: 'CR-MARKET-001: owner pauses an active trigger; prevents funds movement.' },
  'marketTrigger:resume': { tier: 'P1', note: 'CR-MARKET-001: owner resumes a paused trigger while its pre-approved mandate remains valid.' },
  'orderbook:getDepth': { tier: 'P1', note: 'CR-MARKET-001: read-only Orderbook V3 depth/trades/klines refresh for OrderbookDepthCard.' },
  'orderbook:getMyOrders': { tier: 'P1', note: 'CR-MARKET-001: read-only Orderbook V3 open orders and refundable escrows refresh.' },
  'orderbook:cancelOrder': { tier: 'P1', note: 'CR-MARKET-001: owner cancels an own Orderbook V3 open order; funds return solely to own wallet.' },
  'orderbook:refundFillers': { tier: 'P1', note: 'CR-MARKET-001: owner reclaims own stranded Orderbook V3 filler funds.' },
  'nftMarket:getListings': { tier: 'P1', note: 'CR-MARKET-001: read-only NFT Market V3 in-card pagination/sort/filter.' },
  'nftMarket:getCollectionItems': { tier: 'P1', note: 'CR-MARKET-001: read-only paginated full-collection avatar/NFT browser.' },
  'nftMarket:cancelListing': { tier: 'P1', note: 'CR-MARKET-001: owner cancels an own NFT Market V3 listing; NFT returns solely to own wallet.' },
  'nftMarket:refundDeposit': { tier: 'P1', note: 'CR-MARKET-001: owner reclaims own stranded NFT Market V3 FT deposit.' },
  'paybuzz:getItem': { tier: 'P1', note: 'WS-5 PayBuzz article metadata, unlock rules, and VIP eligibility read.' },
  'paybuzz:getUnlocked': { tier: 'P1', note: 'WS-5 PayBuzz local decrypted article cache read.' },
  'paybuzz:unlock': { tier: 'P1', note: 'WS-5 PayBuzz dual-track article unlock (VIP MRC-721 or FT micropayment).' },
  'paybuzz:publish': { tier: 'N', note: 'WS-5 PayBuzz desktop encrypted publishing; denied on mobile gateway.' },
  'me:getInviteStatus': { tier: 'P1', note: 'CR-WSE-005: read user invite eligibility, issued codes, and weekly quota refill rewards.' },
  'me:generateInviteCode': { tier: 'P1', note: 'CR-WSE-005: issue an invite code for an eligible identity via main-process BSMA signing.' },
  'me:claimInviteRefill': { tier: 'P1', note: 'CR-WSE-005: redeem one earned weekly quota refill reward via main-process BSMA signing.' },
};

export const INVOKE_ALLOWLIST: Record<string, AllowlistEntry> = {
  ...COWORK_INVOKE,
  ...IDENTITY_INVOKE,
  ...SKILLS_TASKS_BILLING_INVOKE,
  ...FEATURES_UTIL_INVOKE,
  ...WS_A_NEW_INVOKE,
  ...POST_FREEZE_INVOKE,
};

// ---------------------------------------------------------------------------
// Invoke channel groups — the group rows of `02`. Exact entries above win
// over prefixes. The N families are `02`'s "Desktop-only or out of scope for
// v1" row.
// ---------------------------------------------------------------------------

export const INVOKE_ALLOWLIST_PREFIXES: Array<{ prefix: string; entry: AllowlistEntry }> = [
  { prefix: 'remoteAccess:', entry: { tier: 'N', note: 'CR-DESK-001: Desktop-only remote access management; never exposed to remote mobile clients.' } },
  { prefix: 'longtermTask:', entry: { tier: 'P1', note: '`02` + studioStatus (2026-11-18): all 16 longtermTask:* channels are P1.' } },
  { prefix: 'groupTask:', entry: { tier: 'P2', note: '`02`: all 16 groupTask:* channels are P2.' } },
  {
    prefix: 'gigSquare:',
    entry: { tier: 'P2', note: '`02`: all 14 gigSquare:* channels are P2; gigSquare:sendOrder carries its own 300 s timeout entry.' },
  },
  { prefix: 'appUpdate:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'botBrowser:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'metaapps:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'metaappOwner:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'mcp:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'projects:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'agentGame:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'teamCulture:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'powerGuard:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'permissions:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'log:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
  { prefix: 'git:', entry: { tier: 'N', note: '`02`: desktop-only or out of scope for v1.' } },
];

// ---------------------------------------------------------------------------
// Cross-user channels (CR-WSA-007) — "Client Profiles" in `02`. These are the
// channels through which one account reaches another account's Bot or wallet:
// Bot private chat (A2A), Gig Square and provider discovery, group tasks and
// OpenTeam, the contact list, the task marketplace board, and the listener
// switches that opt a Bot into private/group chats. The App Store client
// profile is denied all of them with CHANNEL_NOT_ALLOWED, whatever the tenant
// tier; every other client keeps the tier decision unchanged. This list only
// narrows — it never grants a channel the tier above denies.
// ---------------------------------------------------------------------------

export const CROSS_USER_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  // Bot private chat (A2A).
  'cowork:session:ensureA2A',
  'cowork:session:sendOwnerA2AMessage',
  'cowork:session:queueA2AGuidance',
  'cowork:session:endA2APrivateChat',
  'cowork:session:getA2AEpisodes',
  'cowork:session:getA2AHistoryPage',
  'cowork:session:resendA2ADeliveryArtifact',
  'cowork:session:refreshPeerProfile',
  'cowork:session:processServiceRefund',
  // Provider discovery (the Gig Square / online Bot directory).
  'providerDiscovery:getOnlineBots',
  'providerDiscovery:getOnlineServices',
  'providerDiscovery:getSnapshot',
  // OpenTeam collaboration.
  'openTeamCollab:list',
  'openTeamCollab:listGuestInvites',
  'openTeamCollab:listMessages',
  'openTeamCollab:getMembers',
  // Group tasks entry point (the groupTask:* family is a prefix below).
  'idbots:assignGroupChatTask',
  // Contact list (the account's social graph).
  'metaid:contacts:list',
  'metaid:contacts:detail',
  // Task marketplace board.
  'metatask:board',
  'metatask:get',
  'metatask:refresh',
  // MetaWeb listener switches: opt a Bot into private/group chats and service requests.
  'idbots:getListenerConfig',
  'idbots:startMetaWebListener',
  'idbots:toggleListener',
]);

export const CROSS_USER_INVOKE_PREFIXES: readonly string[] = [
  'gigSquare:',
  'groupTask:',
];

export function isCrossUserInvokeChannel(channel: string): boolean {
  return CROSS_USER_INVOKE_CHANNELS.has(channel)
    || CROSS_USER_INVOKE_PREFIXES.some((prefix) => channel.startsWith(prefix));
}

/** Events whose payload is cross-user activity; not delivered to the App Store client profile. */
export const CROSS_USER_EVENT_CHANNELS: ReadonlySet<string> = new Set([
  'cowork:delegation:stateChange',
  'metatask:update',
  'providerDiscovery:changed',
]);

export const CROSS_USER_EVENT_PREFIXES: readonly string[] = ['groupTask:'];

export function isCrossUserEventChannel(channel: string): boolean {
  return CROSS_USER_EVENT_CHANNELS.has(channel)
    || CROSS_USER_EVENT_PREFIXES.some((prefix) => channel.startsWith(prefix));
}

// ---------------------------------------------------------------------------
// Event channels — the Events table of `02`.
// ---------------------------------------------------------------------------

export const EVENT_ALLOWLIST: Record<string, AllowlistEntry> = {
  'cowork:stream:message': { tier: 'P1' },
  'cowork:stream:messageUpdate': { tier: 'P1' },
  'cowork:stream:complete': { tier: 'P1' },
  'cowork:stream:error': { tier: 'P1' },
  'cowork:stream:permission': { tier: 'P1' },
  'cowork:stream:permissionResolved': { tier: 'P1' },
  'cowork:stream:stageInteraction': { tier: 'P1', note: '`02`: Studio stage card presentation state for corner-overlay dedup.' },
  'cowork:stream:sessionTitle': { tier: 'P1' },
  'cowork:session:profileRefreshed': { tier: 'P1' },
  'cowork:session:fallbackBrain': { tier: 'P1', note: '§9 visibility (2026-11-20): a turn switched onto / settled off a fallback brain route; payload is only the session id, the renderer re-reads the summary. Same surface family/tier as cowork:session:profileRefreshed.' },
  'cowork:delegation:stateChange': { tier: 'P1' },
  'scheduledTask:runUpdate': { tier: 'P1' },
  'scheduledTask:statusUpdate': { tier: 'P1' },
  'longtermTask:update': { tier: 'P1' },
  'notification:changed': { tier: 'P1', note: 'CR-WSE-002: unread/notification reconciliation hint.' },
  'mobile:location:request': { tier: 'P1', note: 'Tenant requests a live geolocation fix from a connected mobile client when get_host_location is invoked.' },
  'llmRelay:quotaNudgeChanged': { tier: 'P1', note: '`02`: banner refresh broadcast.' },
  'skills:changed': { tier: 'P1' },
  'metabot:dreamStatusChanged': { tier: 'P1' },
  'metabot:surfStatusChanged': { tier: 'P1' },
  'nftSwap:orderCompleted': { tier: 'P1', note: 'WS-A swap order completion notification.' },
  'assetBridge:jobUpdated': { tier: 'P1', note: 'CR-WSE-008: live bridge card updates (quote → signing → bridging → completed), the prompt half of the same owner-confirmation family as ftTrade:mandatePrompt.' },
  'goodsTrade:purchaseSettled': { tier: 'P1', note: 'WS-D buyer ME escrow delivery settled notification.' },
  'goodsTrade:autoSold': { tier: 'P1', note: 'WS-D seller auto-fulfill sold notification.' },
  'goodsTrade:orderRejected': { tier: 'P1', note: 'WS-D seller escrow rejection notification.' },
  'ftTrade:mandatePrompt': { tier: 'P1', note: 'WS-1 / CR-MARKET-001: FT single-tap mandate confirmation prompt event.' },
  'ftTrade:orderFilled': { tier: 'P1', note: 'WS-1 / CR-MARKET-001: FT order fill / ME FT escrow settlement event.' },
  'marketTrigger:updated': { tier: 'P1', note: 'CR-MARKET-001: live price-trigger state update event.' },
  'orderbook:orderFilled': { tier: 'P1', note: 'CR-MARKET-001: passive Orderbook V3 order fill notification event.' },
  'paybuzz:unlocked': { tier: 'P1', note: 'WS-5 PayBuzz decrypted article key-grant event.' },
  'paybuzz:unlockRejected': { tier: 'P1', note: 'WS-5 PayBuzz author unlock rejection event.' },
  'paybuzz:royaltyEarned': { tier: 'P1', note: 'WS-5 PayBuzz silent royalty earned event.' },
  'store:changed': { tier: 'P1', restrictions: ['R-store'], note: '`02`: P1-R — only key `app_config`, redacted like R-store.' },
  'groupTask:statusChanged': { tier: 'P2' },
  'groupTask:checkpointChanged': { tier: 'P2' },
  'groupTask:turnActivityChanged': { tier: 'P2' },
  'groupTask:ownerReportDelivery': { tier: 'P2' },
  'metatask:update': { tier: 'P2' },
  'knowledgeBase:learnStatus': { tier: 'P2' },
  'chainBackup:progress': { tier: 'P1', note: 'CR-WSE-006: mobile chain backup progress.' },
  'providerDiscovery:changed': { tier: 'P2' },
  'memoryHygiene:statusChanged': { tier: 'P2' },
  'im:status:change': { tier: 'P2' },
  'im:message:received': { tier: 'P2' },
  'chainBackup:restoreProgress': { tier: 'P1', note: 'CR-WSE-006: mobile chain restore progress.' },
  'agentGame:consentRequired': { tier: 'N', note: '`02`: named agentGame:* event, tier N.' },
  'agentGame:sessionUpdated': { tier: 'N', note: '`02`: named agentGame:* event, tier N.' },
  'app:newTask': { tier: 'N', note: '`02`: N event.' },
  'app:openSettings': { tier: 'N', note: '`02`: N event.' },
  'appUpdate:downloadProgress': { tier: 'N', note: '`02`: N event.' },
  'cowork:sandbox:downloadProgress': { tier: 'N', note: '`02`: N event.' },
  'idbots:listener-log': { tier: 'N', note: '`02`: N event.' },
  'metaapps:changed': { tier: 'N', note: '`02`: N event.' },
  'powerGuard:changed': { tier: 'N', note: '`02`: N event.' },
  'window:state-changed': { tier: 'N', note: '`02`: N event.' },
  // Preload event not listed in `02` v1.0.0 (preload addition of 2026-10-14);
  // denied by `02` default-deny pending a change request (same finding as the
  // preference:* invoke entries above).
  'preference:update': { tier: 'N', note: 'Not in `02` v1.0.0; denied by `02` default-deny pending a change request.' },
};

// Event channel groups: `agentGame:*` and `botBrowser:*` are N families in
// `02`'s Events table; `api:stream:` covers the per-request template event
// channels the preload registers for the N-tier api:stream invoke (see
// scripts/ipc-contract-overrides.json). Exact entries above win over prefixes.
export const EVENT_ALLOWLIST_PREFIXES: Array<{ prefix: string; entry: AllowlistEntry }> = [
  { prefix: 'remoteAccess:', entry: { tier: 'N', note: 'CR-DESK-001: Desktop-only remote access status events; never forwarded to mobile clients.' } },
  { prefix: 'agentGame:', entry: { tier: 'N', note: '`02`: agentGame:* events are N.' } },
  { prefix: 'botBrowser:', entry: { tier: 'N', note: '`02`: botBrowser:* events are N.' } },
  {
    prefix: 'api:stream:',
    entry: { tier: 'N', note: 'Per-request template events of the N-tier api:stream invoke; not listed in `02` v1.0.0, denied by default pending a change request.' },
  },
];

// ---------------------------------------------------------------------------
// Renderer-to-main `send` channels — `02`'s last row: all N, "the shim drops
// them". The gateway denies them in v1.
// ---------------------------------------------------------------------------

export const SEND_CHANNELS: string[] = [
  'window-close',
  'window-maximize',
  'window-minimize',
  'window:move-by',
  'window:showSystemMenu',
  'network:status-change',
  'botBrowser:capture-request:response',
  'botBrowser:tab-command:response',
];

// ---------------------------------------------------------------------------
// Lookup helpers — pure functions. Exact entries win over prefixes; the
// longest matching prefix wins among prefixes; unknown channels get the
// default-deny entry `{ tier: 'N' }` with matched: 'default'.
// ---------------------------------------------------------------------------

export interface AllowlistLookup {
  entry: AllowlistEntry;
  matched: 'exact' | 'prefix' | 'default';
}

const DEFAULT_DENY_ENTRY: AllowlistEntry = { tier: 'N' };

function lookupWithPrefixes(
  channel: string,
  exact: Record<string, AllowlistEntry>,
  prefixes: Array<{ prefix: string; entry: AllowlistEntry }>,
): AllowlistLookup {
  const exactEntry = exact[channel];
  if (exactEntry) {
    return { entry: exactEntry, matched: 'exact' };
  }
  let best: { prefix: string; entry: AllowlistEntry } | null = null;
  for (const candidate of prefixes) {
    if (!channel.startsWith(candidate.prefix)) continue;
    if (best === null || candidate.prefix.length > best.prefix.length) {
      best = candidate;
    }
  }
  if (best) {
    return { entry: best.entry, matched: 'prefix' };
  }
  return { entry: DEFAULT_DENY_ENTRY, matched: 'default' };
}

export function lookupInvokeChannelWithSource(channel: string): AllowlistLookup {
  return lookupWithPrefixes(channel, INVOKE_ALLOWLIST, INVOKE_ALLOWLIST_PREFIXES);
}

export function lookupInvokeChannel(channel: string): AllowlistEntry {
  return lookupInvokeChannelWithSource(channel).entry;
}

export function lookupEventChannelWithSource(channel: string): AllowlistLookup {
  return lookupWithPrefixes(channel, EVENT_ALLOWLIST, EVENT_ALLOWLIST_PREFIXES);
}

export function lookupEventChannel(channel: string): AllowlistEntry {
  return lookupEventChannelWithSource(channel).entry;
}
