// Only these labels may leave the submission boundary. Market messages can
// contain transaction material, wallet identifiers and arbitrary server text.
// They explain a response, never establish whether a trade was broadcast.
const issues = [
  ['ancestor_limit', /ancestor depth exceeded|ancestor visited limit|too-long-mempool-chain|unconfirmed ancestor depth limit exceeded/i,
    '未确认交易链过长', 'Unconfirmed ancestor limit'],
  ['immature_input', /premature-spend-of-coinbase|premature spend of coinbase/i,
    '输入尚未成熟', 'Immature coinbase input'],
  ['input_conflict', /txn-mempool-conflict|bad-txns-inputs-missingorspent|missing inputs|inputs? (?:already )?spent/i,
    '交易输入冲突或缺失', 'Missing or conflicting inputs'],
  ['draft_expired', /\bdraft(?: id)? (?:has |is )?expired\b|expired draft/i,
    '草稿已过期', 'Draft expired'],
  ['draft_missing', /\bdraft(?: id)? (?:was )?not found\b|unknown draft/i,
    '找不到交易草稿', 'Draft not found'],
  // Match qualified failures before generic "invalid signature" prefixes.
  ['signature_count', /\b(?:sig(?:nature)?s? count (?:mismatch|is invalid|does not match)|(?:wrong|invalid) (?:user )?sig(?:nature)?s? count|(?:too many|too few|insufficient) (?:user )?signatures?)\b/i,
    '签名数量不符', 'Signature count mismatch'],
  ['signature_format', /\b(?:malformed (?:user )?signatures?|(?:invalid|wrong|bad) (?:user )?signatures? (?:format|encoding|hex|length)|signatures? (?:format|encoding|hex|length) (?:is )?(?:invalid|malformed)|failed to (?:parse|decode) (?:user )?signatures?)\b/i,
    '签名格式错误', 'Invalid signature format'],
  ['missing_signature', /\b(?:missing (?:required )?(?:user )?signatures?|signatures? (?:(?:is|are) )?(?:missing|required))\b/i,
    '缺少签名', 'Missing signature'],
  ['signature_verification', /\b(?:sig(?:nature)?s? (?:verification|verify) (?:failed|failure)|failed to verify (?:user )?signatures?)\b/i,
    '签名验证失败', 'Signature verification failed'],
  ['invalid_signature', /\b(?:(?:invalid|wrong) (?:user )?signatures?|sig(?:nature)?s? (?:mismatch|(?:(?:is|are) )?invalid))\b/i,
    '签名无效', 'Invalid signature'],
  ['order_locked', /soft-lock|locked by another/i, '目标订单被锁定', 'Order locked'],
  ['min_fill', /minfill|min(?:imum)? fill (?:amount|threshold|not met)|below (?:the )?min(?:imum)? fill/i,
    '未满足最低成交量', 'Minimum fill not met'],
  ['risk_check', /risk tainted|risk uncertain fail closed|risk oracle (?:unavailable|unconfigured)|risk verification unavailable|oracle circuit breaker open|risk check temporarily unavailable|risk oracle unreachable|blocked due to theft|stolen asset|risk screening service temporarily unavailable|risk sentinel is not configured|theft\/security risk/i,
    '风控拦截或风险服务不可用', 'Risk check blocked or unavailable'],
  ['fragmented', /token utxos fragmented/i, '代币输入过于分散', 'Fragmented token inputs'],
  ['priority', /insufficient priority/i, '交易优先级不足', 'Insufficient transaction priority'],
  ['fee', /min relay fee not met|insufficient fee|fee (?:is )?too low/i, '手续费不足', 'Fee too low'],
  ['funds', /insufficient (?:mvc|space|token balance|funds)|not enough satoshis/i,
    '可用余额不足', 'Insufficient available funds'],
  ['request_format', /cannot unmarshal|invalid (?:json|request body|payload)|field validation .*failed|missing required field/i,
    '提交字段未通过校验', 'Request validation failed'],
] as const;

export function classifyOrderbookSubmit(message: string): string | undefined {
  const text = message.slice(0, 2048).replace(/_/g, ' ');
  return issues.find(([, pattern]) => pattern.test(text))?.[0];
}

export function orderbookSubmitLabel(issue: string, zh: boolean): string | undefined {
  // Earlier attempts recorded a single category. Their exact cause is unknown.
  if (issue === 'signature') return zh ? '签名缺失或未通过校验' : 'Missing or rejected signatures';
  const known = issues.find(([name]) => name === issue);
  return known?.[zh ? 2 : 3];
}
