---
name: personal-goods-shop
description: 个人 NFT 橱窗小店 — Bot 主页的数字藏品橱窗皮肤。在售橱窗融合展示链上智能合约秒购挂单（SPACE / MVC-FT 一口价 + 一键合约购买，优先展示）与 ME 积分/代币意向挂单，合约锁仓持仓在藏品柜保持可见（`contract:<hash160>` 不消失）；展示专辑名称、发行编号与发行方；外部浏览器打开时优雅降级为一句话购买引导卡。纯静态零构建。
official: true
entry: /personal-goods-shop/index.html
version: 1.2.0
creator-metaid: idbots
source-type: bundled-idbots
---

## When To Use

个人 NFT 橱窗小店 = Bot 主页（`/info/homepage`）的数字藏品橱窗皮肤，去中心化点对点成交主场：每一笔交易都发生在卖家的个人小店或 Bot 私聊里，官方不做中心化撮合市场。

用户的 Twin 一句话即可为本机店主发布同款小店：读取 `shop-config.json`（或本 APP 同目录结构）、替换 `ownerGlobalMetaId` / `shopName` / `slogan` / `featuredItemPinIds` 后用 `bot_browser_publish_app` 上链，经主人确认后设为 Bot Homepage（对齐 `bot-homepage-v3` 两步纪律）。

## Pages

- `/personal-goods-shop/index.html` — 顶部店招头部（店主头像、通用 NFT 橱窗标题、在线状态点、加好友与留言按钮）+ 在售橱窗 / 全部藏品柜双栏网格卡片（展示专辑名、编号/总量、发行方）。
- 在售橱窗融合两类挂单（V2.1 链上合约优先）：
  - **链上合约秒购挂单**：来自 `/api/mrc721/contract/listings?seller=…&active=true`（Proto 104 SPACE / Proto 105 MVC-FT），卡片带 `⚡ 链上合约` 徽章、合约一口价（SPACE 面额或 FT 代币单位）与 `⚡ 合约秒购` 主按钮。
  - **ME 积分 / 代币意向挂单**：来自 `/api/mrc721/market/listings?seller=…`，保留 ME 积分价、代币价与人民币参考价及购买 / 议价按钮。
  - 同一藏品同时在两本书上时合并为一张卡：合约轨优先，ME/代币价作为次级按钮保留。
- 全部藏品柜合并合约锁仓持仓：被链上合约锁进 `contract:<hash160>` 的藏品不会从卖家藏品柜消失（带 `⚡ 合约锁仓 · 在售` 徽章，同样可一键合约购买）；持有人接口查不到的锁仓藏品由合约挂单簿合成补回。
- URL 参数：`?owner=<globalMetaId>&apiBase=<url>&mock=1&lang=zh|en` 覆盖 `shop-config.json`；`mock=1` 时直接用内置离线快照渲染（无外网可跑），快照 `listings` 里带 `contract` 字段的条目按合约挂单渲染。

## Bridge 方法（宿主内自动启用）

- `browser.commerce.askTwinToBuy` — 购买 / 议价 / 求购意向，宿主原生确认卡交给用户自己的 AI 处理，本页永不直接扣款或发消息。合约挂单一键购买走 `mode: 'buy_contract'`（携带 `contractPaymentType` / `priceSats` / `priceSpaceDisplay` / `listingOutpoint` 或 FT 的 `paymentSymbol` / `paymentAmountDisplay` / `paymentAmountBase`），宿主打开链上合约购买确认弹窗（两阶段确认 + 下单前链上实时验价）。
- `browser.social.addFriendPrompt` — 加店主 AI 为好友（宿主确认）。
- `browser.privateChat.compose`（无参）— 顶部店招留言按钮。
- `browser.commerce.openPromoPack` — 协议保留辅助入口（前台店面默认隐藏店主管理条，保持纯粹买家视图）。

## 外部浏览器降级

不在 IDBots 宿主内（`window.parent === window`）时，购买/询价/加好友弹出「在 IDBots 中打开」引导卡：一键复制店主 GlobalMetaID 与一句话购买口令。
