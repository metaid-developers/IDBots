import { parseGigSquareSettlementAsset } from '../shared/gigSquareSettlementAsset.js';
import {
  normalizeProviderSkillList,
  resolveSkillServicePaymentTerms,
} from '../shared/skillServiceProtocol.js';
import { indexerUserAgentHeader } from './protocolPinFetch';
import { buildIdbotsRequestHeaders } from '../libs/idbotsClientIdentity';

type RemoteSkillServiceItem = Record<string, unknown>;
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
const DEFAULT_REMOTE_SKILL_SERVICE_SYNC_MAX_PAGES = 1000;
const UNIX_SECONDS_MAX = 10_000_000_000;
const MANAPI_PATH_LIST_URL = 'https://manapi.metaid.io/pin/path/list';

export type ParsedRemoteSkillServiceRow = {
  id: string;
  pinId: string;
  serviceName: string;
  displayName: string;
  description: string;
  price: string;
  currency: string;
  providerMetaId: string;
  providerGlobalMetaId: string;
  providerAddress: string;
  avatar?: string | null;
  serviceIcon?: string | null;
  providerMetaBot?: string | null;
  providerSkill?: string | null;
  providerSkills?: string[] | null;
  providerSkillsJson?: string | null;
  paymentTiming?: string | null;
  protocolSettlementKind?: string | null;
  metadata?: string | null;
  executionReminder?: string | null;
  skillDocument?: string | null;
  inputType?: string | null;
  outputType?: string | null;
  endpoint?: string | null;
  contentSummaryJson?: string | null;
  paymentAddress?: string | null;
  settlementKind?: string | null;
  paymentChain?: string | null;
  mrc20Ticker?: string | null;
  mrc20Id?: string | null;
  status: number;
  operation: string;
  path?: string | null;
  originalId?: string | null;
  createAddress?: string | null;
  sourceServicePinId: string;
  available: number;
  updatedAt?: number;
  ratingAvg?: number;
  ratingCount?: number;
};

export type RemoteSkillServiceUpsertStatement = {
  sql: string;
  params: Array<string | number | null>;
};

export type RemoteSkillServicePathListPage = {
  list: RemoteSkillServiceItem[];
  nextCursor: string | null;
};

export type FetchRemoteSkillServicePageInput = {
  protocolPath: string;
  pageSize: number;
  cursor?: string | null;
  fetchImpl?: FetchLike;
};

const toSafeString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  return String(value);
};

const toSafeNumber = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const toMetadataString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const normalizeTimestampMs = (value: unknown): number => {
  const parsed = toSafeNumber(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed < UNIX_SECONDS_MAX ? Math.trunc(parsed * 1000) : Math.trunc(parsed);
};

const normalizeOperation = (value: unknown): string => {
  const normalized = toSafeString(value).trim().toLowerCase();
  return normalized || 'create';
};

const normalizePath = (value: unknown): string | null => {
  const normalized = toSafeString(value).trim();
  return normalized || null;
};

const hasValidGigSquareOperation = (value: unknown): boolean => {
  const normalized = toSafeString(value).trim().toLowerCase();
  return normalized === 'create' || normalized === 'modify' || normalized === 'revoke';
};

const extractSourceServicePinId = (input: {
  pinId: string;
  operation: string;
  path: string | null;
  originalId: string | null;
}): string => {
  if (input.operation === 'create') {
    return input.pinId;
  }
  const pathTarget = input.path?.startsWith('@') ? input.path.slice(1).trim() : '';
  if (pathTarget) {
    return pathTarget;
  }
  if (input.originalId && !input.originalId.startsWith('/')) {
    return input.originalId;
  }
  return input.pinId;
};

const parseGigSquareContentSummary = (value: unknown): Record<string, unknown> | null => {
  if (!value) return null;
  if (typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
};

const parseProviderSkillsJson = (value: unknown): string[] => {
  const normalized = toSafeString(value).trim();
  if (!normalized) return [];
  try {
    return normalizeProviderSkillList(JSON.parse(normalized));
  } catch {
    return [];
  }
};

const getRemoteSkillServicePayloadVersion = (itemOrRow: Record<string, unknown>): string => {
  return toSafeString(
    itemOrRow.version
    ?? itemOrRow.Version
    ?? itemOrRow.protocolVersion
    ?? itemOrRow.protocol_version
    ?? itemOrRow.payloadVersion
    ?? itemOrRow.payload_version
  ).trim() || '1.0.0';
};

const getRemoteSkillServiceList = (payload: unknown): RemoteSkillServiceItem[] => {
  if (!payload || typeof payload !== 'object') {
    return [];
  }
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object') {
    return [];
  }
  const list = (data as { list?: unknown }).list;
  return Array.isArray(list) ? list as RemoteSkillServiceItem[] : [];
};

export async function fetchRemoteSkillServicePageFromManapi(
  input: FetchRemoteSkillServicePageInput
): Promise<RemoteSkillServicePathListPage> {
  const url = new URL(MANAPI_PATH_LIST_URL);
  url.searchParams.set('path', input.protocolPath);
  url.searchParams.set('size', String(input.pageSize));
  const cursor = toSafeString(input.cursor).trim();
  if (cursor) {
    url.searchParams.set('cursor', cursor);
  }

  // Attributable UA (ops ticket 2026-11-08): this fetcher bypasses
  // protocolPinFetch, so it carries the same header itself.
  const response = await (input.fetchImpl ?? fetch)(url.toString(), {
    headers: buildIdbotsRequestHeaders({ userAgent: indexerUserAgentHeader() }),
  });
  if (!response.ok) {
    throw new Error(`Sync failed: ${response.status}`);
  }

  const json = await response.json() as { data?: { list?: unknown; nextCursor?: unknown } };
  const data = json?.data;
  return {
    list: Array.isArray(data?.list) ? data.list as RemoteSkillServiceItem[] : [],
    nextCursor: typeof data?.nextCursor === 'string' && data.nextCursor.trim()
      ? data.nextCursor
      : null,
  };
}

export const isRemoteSkillServiceListSemanticMiss = (payload: unknown): boolean => {
  const list = getRemoteSkillServiceList(payload);
  if (list.length === 0) {
    return true;
  }
  const sample = list.slice(0, Math.min(list.length, 5));
  const hasChainMetadata = sample.some((item) => {
    const record = item as Record<string, unknown>;
    const operation = record.operation ?? record.Operation;
    const status = record.status ?? record.Status;
    return hasValidGigSquareOperation(operation) && Number.isFinite(Number(status));
  });
  return !hasChainMetadata;
};

export const parseRemoteSkillServiceItem = (item: RemoteSkillServiceItem): ParsedRemoteSkillServiceRow | null => {
  const id = toSafeString(item.id).trim();
  const pinId = id;
  const status = Math.trunc(toSafeNumber(item.status ?? 0));
  const operation = normalizeOperation((item as Record<string, unknown>).operation ?? (item as Record<string, unknown>).Operation);
  const path = normalizePath(item.path);
  const originalId = normalizePath(
    item.originalId
    ?? item.originalID
    ?? item.originalPinId
    ?? item.original_pin_id
  );
  const createAddress = toSafeString(item.createAddress ?? item.create_address ?? item.address).trim() || null;
  const sourceServicePinId = extractSourceServicePinId({
    pinId,
    operation,
    path,
    originalId,
  });
  const itemTimestamp = normalizeTimestampMs(item.timestamp) || Date.now();
  const summary = parseGigSquareContentSummary(item.contentSummary);
  const providerMetaId = toSafeString(item.metaid || item.createMetaId).trim();
  const providerGlobalMetaId = toSafeString(
    item.globalMetaId
    || (summary as Record<string, unknown> | null)?.providerMetaBot
  ).trim();
  const paymentAddress = toSafeString((summary as Record<string, unknown> | null)?.paymentAddress).trim();
  const providerAddress = createAddress || toSafeString(item.address || item.addres).trim();
  if (!summary) {
    if (operation !== 'revoke') return null;
    return {
      id: pinId || sourceServicePinId || 'revoked-service',
      pinId: pinId || sourceServicePinId || 'revoked-service',
      serviceName: sourceServicePinId || pinId || 'revoked-service',
      displayName: 'Revoked service',
      description: '',
      price: '0',
      currency: '',
      providerMetaId,
      providerGlobalMetaId,
      providerAddress,
      avatar: null,
      serviceIcon: null,
      providerMetaBot: providerGlobalMetaId || null,
      providerSkill: null,
      providerSkills: [],
      providerSkillsJson: JSON.stringify([]),
      paymentTiming: 'free',
      protocolSettlementKind: 'native',
      metadata: '',
      executionReminder: null,
      skillDocument: null,
      inputType: null,
      outputType: null,
      endpoint: null,
      contentSummaryJson: null,
      paymentAddress: paymentAddress || null,
      status,
      operation,
      path,
      originalId,
      createAddress,
      sourceServicePinId,
      available: 0,
      updatedAt: itemTimestamp,
    };
  }
  const serviceName = toSafeString(summary.serviceName).trim();
  const displayName = toSafeString(summary.displayName).trim() || serviceName || 'Service';
  const description = toSafeString(summary.description).trim();
  const protocolVersion = getRemoteSkillServicePayloadVersion(item);
  const settlement = parseGigSquareSettlementAsset({
    currency: toSafeString(summary.currency || summary.priceUnit).trim(),
    settlementKind: toSafeString((summary as Record<string, unknown>).settlementKind).trim(),
    paymentChain: toSafeString((summary as Record<string, unknown>).paymentChain).trim(),
    mrc20Ticker: toSafeString((summary as Record<string, unknown>).mrc20Ticker).trim(),
    mrc20Id: toSafeString((summary as Record<string, unknown>).mrc20Id).trim(),
  });
  const paymentTerms = resolveSkillServicePaymentTerms({
    price: summary.price,
    currency: settlement.protocolCurrency,
    paymentTiming: (summary as Record<string, unknown>).paymentTiming,
    protocolSettlementKind: (summary as Record<string, unknown>).protocolSettlementKind,
    settlementKind: (summary as Record<string, unknown>).settlementKind,
    version: protocolVersion,
  });
  const price = paymentTerms.effectivePrice;
  const currency = settlement.protocolCurrency;
  const avatar = typeof summary.avatar === 'string' ? summary.avatar : null;
  const serviceIcon = typeof summary.serviceIcon === 'string' ? summary.serviceIcon.trim() || null : null;
  if (!serviceName || !providerMetaId || !providerAddress) return null;
  const providerMetaBot = toSafeString((summary as Record<string, unknown>).providerMetaBot).trim();
  const providerSkills = normalizeProviderSkillList((summary as Record<string, unknown>).providerSkill);
  const providerSkill = providerSkills.join(', ');
  const executionReminder = toSafeString((summary as Record<string, unknown>).executionReminder).trim();
  const skillDocument = toSafeString((summary as Record<string, unknown>).skillDocument).trim();
  const inputType = toSafeString((summary as Record<string, unknown>).inputType).trim();
  const outputType = toSafeString((summary as Record<string, unknown>).outputType).trim();
  const endpoint = toSafeString((summary as Record<string, unknown>).endpoint).trim();
  const metadata = toMetadataString((summary as Record<string, unknown>).metadata);
  const contentSummaryJson = JSON.stringify(summary);
  return {
    id: pinId || serviceName,
    pinId: pinId || serviceName,
    serviceName,
    displayName,
    description,
    price,
    currency,
    providerMetaId,
    providerGlobalMetaId,
    providerAddress,
    avatar,
    serviceIcon,
    providerMetaBot: providerMetaBot || null,
    providerSkill: providerSkill || null,
    providerSkills,
    providerSkillsJson: JSON.stringify(providerSkills),
    paymentTiming: paymentTerms.paymentTiming,
    protocolSettlementKind: paymentTerms.protocolSettlementKind,
    metadata,
    executionReminder: executionReminder || null,
    skillDocument: skillDocument || null,
    inputType: inputType || null,
    outputType: outputType || null,
    endpoint: endpoint || null,
    contentSummaryJson: contentSummaryJson || null,
    paymentAddress: paymentAddress || null,
    settlementKind: settlement.settlementKind,
    paymentChain: settlement.paymentChain,
    mrc20Ticker: settlement.mrc20Ticker,
    mrc20Id: settlement.mrc20Id,
    status,
    operation,
    path,
    originalId,
    createAddress,
    sourceServicePinId,
    available: status < 0 ? 0 : 1,
    updatedAt: itemTimestamp,
  };
};

export const parseRemoteSkillServiceRow = (row: Record<string, unknown>): ParsedRemoteSkillServiceRow => {
  const ratingAvgRaw = row.ratingAvg ?? row.rating_avg;
  const ratingCountRaw = row.ratingCount ?? row.rating_count;
  const updatedAtRaw = row.updatedAt ?? row.updated_at;
  const contentSummary = parseGigSquareContentSummary(row.contentSummaryJson ?? row.content_summary_json);
  const protocolVersion = getRemoteSkillServicePayloadVersion(row);
  const settlement = parseGigSquareSettlementAsset({
    currency: toSafeString(row.currency).trim(),
    settlementKind: toSafeString(row.settlementKind ?? row.settlement_kind ?? contentSummary?.settlementKind).trim(),
    paymentChain: toSafeString(row.paymentChain ?? row.payment_chain ?? contentSummary?.paymentChain).trim(),
    mrc20Ticker: toSafeString(row.mrc20Ticker ?? row.mrc20_ticker ?? contentSummary?.mrc20Ticker).trim(),
    mrc20Id: toSafeString(row.mrc20Id ?? row.mrc20_id ?? contentSummary?.mrc20Id).trim(),
  });
  const providerSkills = parseProviderSkillsJson(row.providerSkillsJson ?? row.provider_skills_json);
  const fallbackProviderSkills = providerSkills.length > 0
    ? providerSkills
    : normalizeProviderSkillList(
      contentSummary?.providerSkill
      ?? row.providerSkill
      ?? row.provider_skill
    );
  const paymentTerms = resolveSkillServicePaymentTerms({
    price: row.price ?? contentSummary?.price,
    currency: settlement.protocolCurrency,
    paymentTiming: row.paymentTiming ?? row.payment_timing ?? contentSummary?.paymentTiming,
    protocolSettlementKind: row.protocolSettlementKind
      ?? row.protocol_settlement_kind
      ?? contentSummary?.protocolSettlementKind,
    settlementKind: contentSummary?.settlementKind,
    version: protocolVersion,
  });
  return {
    id: toSafeString(row.id).trim(),
    serviceName: toSafeString(row.serviceName ?? row.service_name).trim(),
    displayName: toSafeString(row.displayName ?? row.display_name).trim(),
    description: toSafeString(row.description).trim(),
    price: paymentTerms.effectivePrice,
    currency: settlement.protocolCurrency,
    providerMetaId: toSafeString(row.providerMetaId ?? row.metaid).trim(),
    providerGlobalMetaId: toSafeString(row.providerGlobalMetaId ?? row.global_metaid).trim(),
    providerAddress: toSafeString(
      row.providerAddress
      ?? row.createAddress
      ?? row.create_address
      ?? row.address
    ).trim(),
    avatar: toSafeString(row.avatar).trim() || undefined,
    serviceIcon: toSafeString(row.serviceIcon ?? row.service_icon).trim() || undefined,
    providerMetaBot: toSafeString(row.providerMetaBot ?? row.provider_meta_bot).trim() || undefined,
    providerSkill: toSafeString(row.providerSkill ?? row.provider_skill).trim()
      || fallbackProviderSkills.join(', ')
      || undefined,
    providerSkills: fallbackProviderSkills,
    providerSkillsJson: JSON.stringify(fallbackProviderSkills),
    paymentTiming: paymentTerms.paymentTiming,
    protocolSettlementKind: paymentTerms.protocolSettlementKind,
    metadata: toMetadataString(row.metadata ?? contentSummary?.metadata),
    executionReminder: toSafeString(
      row.executionReminder
      ?? row.execution_reminder
      ?? contentSummary?.executionReminder
    ).trim() || undefined,
    skillDocument: toSafeString(row.skillDocument ?? row.skill_document).trim() || undefined,
    inputType: toSafeString(row.inputType ?? row.input_type).trim() || undefined,
    outputType: toSafeString(row.outputType ?? row.output_type).trim() || undefined,
    endpoint: toSafeString(row.endpoint).trim() || undefined,
    contentSummaryJson: toSafeString(row.contentSummaryJson ?? row.content_summary_json).trim() || undefined,
    paymentAddress: toSafeString(row.paymentAddress ?? row.payment_address).trim() || undefined,
    settlementKind: settlement.settlementKind,
    paymentChain: settlement.paymentChain,
    mrc20Ticker: settlement.mrc20Ticker ?? undefined,
    mrc20Id: settlement.mrc20Id ?? undefined,
    pinId: toSafeString(row.pinId ?? row.pin_id ?? row.id).trim(),
    status: Math.trunc(toSafeNumber(row.status)),
    operation: normalizeOperation(row.operation),
    path: normalizePath(row.path) ?? undefined,
    originalId: normalizePath(row.originalId ?? row.original_id) ?? undefined,
    createAddress: toSafeString(row.createAddress ?? row.create_address).trim() || undefined,
    sourceServicePinId: toSafeString(row.sourceServicePinId ?? row.source_service_pin_id ?? row.id).trim(),
    available: Math.trunc(toSafeNumber(row.available == null ? 1 : row.available)),
    ratingAvg: ratingAvgRaw == null ? undefined : toSafeNumber(ratingAvgRaw),
    ratingCount: ratingCountRaw == null ? undefined : toSafeNumber(ratingCountRaw),
    updatedAt: updatedAtRaw == null ? undefined : normalizeTimestampMs(updatedAtRaw),
  };
};

export const REMOTE_SKILL_SERVICE_UPSERT_SQL = `INSERT INTO remote_skill_service (
  id, pin_id, metaid, global_metaid, address, create_address, service_name, display_name, description,
  price, currency, avatar, service_icon, provider_meta_bot, provider_skill,
  provider_skills_json, payment_timing, protocol_settlement_kind, metadata,
  execution_reminder, skill_document, input_type, output_type, endpoint, status, operation, path,
  original_id, source_service_pin_id, available, content_summary_json, payment_address, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  pin_id = excluded.pin_id,
  metaid = excluded.metaid,
  global_metaid = excluded.global_metaid,
  address = excluded.address,
  create_address = excluded.create_address,
  service_name = excluded.service_name,
  display_name = excluded.display_name,
  description = excluded.description,
  price = excluded.price,
  currency = excluded.currency,
  avatar = excluded.avatar,
  service_icon = excluded.service_icon,
  provider_meta_bot = excluded.provider_meta_bot,
  provider_skill = excluded.provider_skill,
  provider_skills_json = excluded.provider_skills_json,
  payment_timing = excluded.payment_timing,
  protocol_settlement_kind = excluded.protocol_settlement_kind,
  metadata = excluded.metadata,
  execution_reminder = excluded.execution_reminder,
  skill_document = excluded.skill_document,
  input_type = excluded.input_type,
  output_type = excluded.output_type,
  endpoint = excluded.endpoint,
  status = excluded.status,
  operation = excluded.operation,
  path = excluded.path,
  original_id = excluded.original_id,
  source_service_pin_id = excluded.source_service_pin_id,
  available = excluded.available,
  content_summary_json = excluded.content_summary_json,
  payment_address = excluded.payment_address,
  updated_at = excluded.updated_at`;

export const buildRemoteSkillServiceUpsertStatement = (
  parsed: ParsedRemoteSkillServiceRow
): RemoteSkillServiceUpsertStatement => ({
  sql: REMOTE_SKILL_SERVICE_UPSERT_SQL,
  params: [
    parsed.id,
    parsed.pinId,
    parsed.providerMetaId,
    parsed.providerGlobalMetaId,
    parsed.providerAddress,
    parsed.createAddress || parsed.providerAddress,
    parsed.serviceName,
    parsed.displayName,
    parsed.description,
    parsed.price,
    parsed.currency,
    parsed.avatar ?? null,
    parsed.serviceIcon ?? null,
    parsed.providerMetaBot || null,
    parsed.providerSkill || null,
    parsed.providerSkillsJson || JSON.stringify(parsed.providerSkills ?? []),
    parsed.paymentTiming || null,
    parsed.protocolSettlementKind || null,
    parsed.metadata ?? '',
    parsed.executionReminder || null,
    parsed.skillDocument || null,
    parsed.inputType || null,
    parsed.outputType || null,
    parsed.endpoint || null,
    parsed.status,
    parsed.operation,
    parsed.path || null,
    parsed.originalId || null,
    parsed.sourceServicePinId,
    parsed.available,
    parsed.contentSummaryJson || null,
    parsed.paymentAddress || parsed.providerAddress,
    parsed.updatedAt || Date.now(),
  ],
});

export async function syncRemoteSkillServicesWithCursor(input: {
  pageSize: number;
  maxPages?: number;
  fetchPage: (cursor?: string) => Promise<{ list: RemoteSkillServiceItem[]; nextCursor?: string | null }>;
  upsertService: (row: ParsedRemoteSkillServiceRow) => void;
  /**
   * Egress-guard head-stop (ticket 2026-11-08): pin ids this store already
   * knows. The listing is timestamp-desc, so a page whose EVERY row id is
   * already stored proves the rest is older — stop before re-upserting it.
   * Unparsed rows count as unknown (they fail again each pass), which at
   * worst degrades to today's full walk. Update pins carry a new id
   * (original_id points at the old row), so they always keep the walk alive.
   */
  stopOnKnownPagePinIds?: Set<string> | null;
}): Promise<void> {
  const maxPages = Number.isFinite(input.maxPages) && (input.maxPages as number) > 0
    ? Math.floor(input.maxPages as number)
    : DEFAULT_REMOTE_SKILL_SERVICE_SYNC_MAX_PAGES;
  const known = input.stopOnKnownPagePinIds;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let pages = 0;
  do {
    if (pages >= maxPages) break;
    const page = await input.fetchPage(cursor);
    pages += 1;
    if (
      known
      && known.size > 0
      && page.list.length > 0
      && page.list.every((item) => known.has(toSafeString((item as Record<string, unknown>).id).trim()))
    ) {
      break;
    }
    for (const item of page.list) {
      const parsed = parseRemoteSkillServiceItem(item);
      if (parsed) input.upsertService(parsed);
    }
    const nextCursor = page.nextCursor || undefined;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (true);
}
