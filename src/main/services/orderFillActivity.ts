import { createHash } from 'node:crypto';
import type { ActivityProcess } from '../../renderer/types/activityCenter';
import type { SqliteDatabase } from '../sqliteTypes';

// The watcher records one durable event per sold lot. Read only identifiers
// needed to check its source. Notification copy and wallet fields stay local.
const fills = `
  WITH matched AS (
    SELECT e.created_at AS at, o.metabot_id, o.chain, o.rail, o.asset_key, o.batch_group_id, o.listing_key
      FROM notification_events e
      JOIN ft_active_orders o ON e.metabot_id = o.metabot_id AND e.event_id = 'ft-fill:' || o.listing_key
     WHERE e.category = 'work' AND e.type = 'ft.order.filled' AND e.created_at > 0
       AND e.created_at >= o.updated_at AND e.created_at <= ?
       AND o.status = 'filled' AND trim(o.filled_tx_id) <> ''
       AND o.metabot_id > 0 AND trim(o.listing_key) <> '' AND trim(o.asset_key) <> ''
       AND ((o.chain = 'mvc' AND o.rail = 'mvc-tokensell') OR (o.chain = 'btc' AND o.rail = 'btc-psbt'))
  ), recent AS (
    SELECT * FROM matched ORDER BY at DESC, listing_key DESC LIMIT 200
  ), batches AS (
    SELECT metabot_id, chain, rail, asset_key, batch_group_id, count(*) AS total,
           sum(listing_key IN (SELECT listing_key FROM matched)) AS sold,
           sum(status = 'active') AS active, sum(status = 'canceled') AS canceled,
           sum(status = 'expired') AS expired
      FROM ft_active_orders
     WHERE batch_group_id IN (SELECT batch_group_id FROM recent WHERE trim(batch_group_id) <> '')
     GROUP BY metabot_id, chain, rail, asset_key, batch_group_id
  )
  SELECT r.at, r.metabot_id, r.chain, r.rail, r.asset_key, r.batch_group_id, r.listing_key,
         b.total, b.sold, b.active, b.canceled, b.expired
    FROM recent r LEFT JOIN batches b USING (metabot_id, chain, rail, asset_key, batch_group_id)
   ORDER BY r.at DESC, r.listing_key DESC`;

export function orderFillActivity(db: SqliteDatabase, zh: boolean): ActivityProcess[] {
  let rows: unknown[][];
  try {
    rows = db.exec(fills,[Date.now()])[0]?.values ?? [];
  } catch (error) {
    // Either optional ledger may be absent or incomplete on older profiles.
    // Reading the center must never install or migrate the trading tables.
    if (error instanceof Error && /no such (table|column):/i.test(error.message)) return [];
    throw error;
  }
  const orders = new Map<string, ActivityProcess>();
  for (const row of rows) {
    const [at, bot, chain, rail, asset, batch, listing] = row;
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(bot)) continue;
    // An empty legacy batch key identifies only this lot. Batch totals use
    // the complete ledger, even when older events fall outside the timeline.
    const grouped = Boolean(String(batch ?? '').trim());
    const [total, sold, active, canceled, expired] = grouped ? row.slice(7).map(Number) : [1, 1, 0, 0, 0];
    // A filled sibling without its own matching receipt cannot close the batch.
    const unchecked = total - sold - active - canceled - expired;
    if (!sold || unchecked < 0) continue;
    const scope = JSON.stringify([bot, chain, rail, asset, grouped ? batch : null, grouped ? null : listing]);
    const actor = 'Bot #' + bot;
    let order = orders.get(scope);
    if (!order) {
      const status = [
        unchecked && (zh ? unchecked + ' 份待核实' : unchecked + ' unconfirmed'),
        active && (zh ? active + ' 份仍在挂牌' : active + ' still listed'),
        canceled && (zh ? canceled + ' 份已撤销' : canceled + ' canceled'),
        expired && (zh ? expired + ' 份已过期' : expired + ' expired'),
      ].filter(Boolean).join(' · ');
      order = {
        id: 'order:' + createHash('sha256').update(scope).digest('hex').slice(0, 24),
        kind: 'order', actor, at: Number(at), state: active || unchecked ? 'active' : 'completed',
        title: zh ? `卖单已成交 ${sold}/${total} 份` : `Sell order · ${sold}/${total} filled`,
        origin: zh ? '订单跟踪' : 'Order tracking',
        reason: status || (zh ? '全部成交' : 'All lots filled'),
        sessions: [], decisions: [], reports: [], logs: [],
      };
      orders.set(scope, order);
    }
    if (order.logs.length < 60) {
      order.logs.push({ at: Number(at), actor, text: zh ? '一份卖单成交' : 'One sell lot filled', status: 'completed' });
    }
  }
  return [...orders.values()];
}
