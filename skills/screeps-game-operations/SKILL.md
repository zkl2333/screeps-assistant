---
name: screeps-game-operations
description: 核查 Screeps 市场、终端（Terminal）与资源可达性时使用。
---

# Screeps 游戏规则与外部核查

本 Skill 用于不依赖具体 Bot 框架的市场、终端（Terminal）、资源与经济状态核查。官方规则以 [Screeps 文档](https://docs.screeps.com/) 为准；外部 API 只用于读取事实，不替代游戏规则。

## 一、先分清三类资源口径

1. **帝国总库存**：所有自有房仓库（Storage）、终端（Terminal）、实验室（Lab）、工厂（Factory）等结构中的资源总和。
2. **终端可达库存**：拥有可用终端（Terminal）的房间内，可搬进终端并参与跨房调拨或市场交易的资源。
3. **需求方可用库存**：具体实验室（Lab）、工厂（Factory）、`Power Spawn` 等当前能实际拿到的资源。

关键判断：**账上有资源，不等于需求方拿得到。**

- 无终端房里的资源属于帝国资产，但不能立即调到其他房。
- 多个有终端的房间构成可互相发送资源的网络。
- 实验室（Lab）缺料时，要看它所在终端网络的库存；不能只看帝国总库存。
- 出售时只能把当前可达、可搬入终端的库存视为可出售库存。

## 二、市场费用与成交规则

### 创建订单

买单和卖单创建时都立即收取挂单手续费：

```text
创建费 = price × totalAmount × 5%
```

- 创建费不是利润保证。
- 订单未成交，仍占用已支付费用；订单过期时按官方规则退还剩余部分。
- 提高订单价格会按价差和剩余数量补收 5% 费用。
- 扩充订单数量会按新增数量补收 5% 费用。

### 直接成交

`Game.market.deal` 不再向主动成交方收创建费，但会消耗执行方终端（Terminal）的能量路费（交易能量），并占用其冷却。

- 吃别人买单卖资源：我方支付交易能量，立即获得信用点（Credits）。
- 吃别人卖单买资源：我方支付信用点（Credits）和交易能量。
- 订单拥有者不承担这次主动成交的能量费用。

比较挂单与直接成交时，用净值而不是名义单价：

```text
挂卖单净单价 ≈ 挂单价 × 95%
直接卖出净单价 ≈ 买单价 − 交易能量 × 能量估值 / 数量
```

分批挂单只降低首次所需现金，不改变 5% 费率，也不保证成交。

## 三、硬保底资金的正确口径

如果要求账户始终保留固定信用点（Credits），预算必须同时考虑：

```text
可用预算 = 当前余额
         − 硬保底
         − 已有未成交买单的剩余本金
         − 本 tick 已成功操作占用的预算
```

新订单需要占用：

- 新卖单：创建费；
- 新买单：全部本金 + 创建费。

原因：买单创建时只扣 5% 费用，本金会在未来成交时扣除。只检查创建时余额，不能保证未来成交后仍高于保底。

## 四、核查顺序

必须显式指定 `--shard`（下例用 `shard2`），不要依赖 CLI 默认值。命令在 screeps-assistant 仓库目录下运行，**优先使用 0 console 额度的现役内置只读子命令**（CLI 与 MCP `screeps_<命令>` 同源，无需直接调用上游 `npx screeps-api` 或发 `console` 表达式）。

### 1. 当前 tick、账户与全服耗时

```bash
node bin/screeps-assistant.js world --target main --shard shard2 --pick gameTime
node bin/screeps-assistant.js account --target main
node bin/screeps-assistant.js server-status --shard shard2
```

- 账户市场余额读取 `account` 输出的 `money`（即 `authMe.money`）。`credits` 不是当前市场余额口径，不能混用。
- `server-status`（MCP: `screeps_server-status`）免鉴权查询全服 `Shard` 实时 `mspt`、`tick`、停顿/慢标记及官方 API 探针状态，可选 `--range 24h|7d|30d` 看区间分布。

### 2. 自有订单与资金流水

```bash
node bin/screeps-assistant.js market --target main --shard shard2
node bin/screeps-assistant.js money --page 0 --target main
```

- 对应 MCP 工具：`screeps_market`、`screeps_money`（`--page` 从 0 开始，输出含按类型汇总净变化的 `summary` 与明细 `list`）。
- 流水中的常见类型：
  - `market.fee`：创建或调整订单手续费；
  - `market.buy`：购买资源、余额减少；
  - `market.sell`：出售资源、余额增加。

先按 `tick` 排顺序，再解释“为什么余额突然变化”。同一 `tick` 可能先卖出、再挂单、再买入。

### 3. 帝国库存与房间实时结构

```bash
node bin/screeps-assistant.js stock --target main --shard shard2 --boosts
node bin/screeps-assistant.js stock <room> --resource energy,X,ops --target main --shard shard2
node bin/screeps-assistant.js stock --all-shards --target main
node bin/screeps-assistant.js room <room> --target main --shard shard2
node bin/screeps-assistant.js room <room> --objects --target main --shard shard2
node bin/screeps-assistant.js room <room> --objects --filter type=lab --fields _id,x,y,store,cooldown,actionLog --target main --shard shard2
```

- `stock`（MCP: `screeps_stock`）为 0 console 额度帝国/跨 `Shard`（`--all-shards`）资源盘点，覆盖仓库（Storage）/终端（Terminal）/实验室（Lab）/工厂（Factory）全库存；省略 `<room>` 即汇总该 `Shard` 全部己方房间。
- `room <room>` 摘要已包含控制器（Controller）、仓库（Storage）/终端（Terminal）/实验室（Lab）/工厂（Factory）/核弹发射井（Nuker）详情，支持逗号分隔多房；`room <room> --objects` 返回全部原样对象（不需要视野，不占 console 额度）。

至少提取：

- 仓库（Storage）、终端（Terminal）的 `store`；
- 实验室（Lab）的 `store`、`cooldown`、`actionLog.runReaction`；
- 终端（Terminal）的冷却；
- 正在搬运资源的 `creep` `store`。

一次快照只能说明当前状态。判断“正在搬运”应同时核对：

- 房间 `Memory` 中的准备字段；
- 搬运 `creep` 携带物；
- 终端（Terminal）数量变化；
- 后续市场流水。

终端某资源上涨，不能单独证明它正在为市场交易备货。

### 4. 市场行情

```bash
node bin/screeps-assistant.js market --resource O --limit 5 --target main --shard shard2
node bin/screeps-assistant.js market --resource energy,X,ops --limit 5 --all-shards --target main
node bin/screeps-assistant.js market --index --target main --shard shard2
```

- `market`（MCP: `screeps_market`）传 `--resource`（支持逗号多品）时自动聚合实时盘口（`topBuys` / `topSells` / `spread` / 买卖总量）与近期成交统计（`recentStats`）；传 `--index` 查看当前 `Shard` 所有活跃挂单资源与挂单数；传 `--all-shards` 跨全部 `Shard` 汇总。
- 订单是实时挂单；`recentStats` 是历史成交统计。
- 选择订单时同时考虑价格、剩余数量、距离和交易能量（能量路费）。
- 不把少量异常高价单当成稳定市场价格。

### 5. 异常回放、实时监听与代码核对（按需）

| 场景 | 内置只读命令（MCP 同源） |
| --- | --- |
| 战后/异常时间线拼接 | `node bin/screeps-assistant.js incident <room> --tick <start> --to <end> --target main --shard shard2`（`shardSeason` 官服 404 时默认回退 `defaul.to/s12` 归档，可选 `--source auto\|official\|archive`） |
| 单点回放与变化明细 | `node bin/screeps-assistant.js history <room> --tick <tick> --to <end> --changed hits,store --best-effort --target main --shard shard2`（支持 `--source`） |
| WebSocket 零轮询事件唤醒 | `node bin/screeps-assistant.js watch --room <room> --on hostile-enter,structure-destroyed,creep-die --timeout 15m --target main --shard shard2` |
| 线上代码与本地构建产物校验 | `node bin/screeps-assistant.js code --verify dist/ --target main`（逐模块比对大小与 SHA-256） |

## 五、实验室（Lab）断供判据

以 `O + H → OH`（氧 + 氢 → 氢氧根）为例：

1. 反应配置是否仍是 O/H（氧/氢）；
2. 两座原料实验室（Lab）是否分别有 O、H；
3. 产物实验室（Lab）是否有空位；
4. 终端（Terminal）网络是否有原料；
5. 若帝国有原料但终端网络没有，视为不可达库存；
6. `busy` 增长说明反应运行过，`waiting` 增长说明当前条件不满足。

不能仅凭“帝国库存有 H（氢）”判断实验室不该等待。

> 术语约定：资源与矿物中仅 `H`（氢）、`O`（氧）、`X`（催化剂）译中文，`U/L/K/Z/G` 保留英文原词或字母代码（严禁误译为铀/锂/钾/锌）；压缩矿称「压缩 U/L/K/Z 棒」「熔融 G」；沉积物为 `biomass`（生物质）、`metal`（金属）、`silicon`（硅）、`mist`（薄雾）。

## 六、安全边界

- 默认只使用 0 console 额度的只读内置子命令，避免滥用 `console` 表达式。
- 市场成交、创建/取消订单、Console 写入、Memory 写入都属于副作用操作，必须获得明确授权。
- Bot 的代码发布走它自己的发布流程（如 CI），不通过外部 API 直推。
- 不保存 Token、完整 Memory、订单 ID 或动态余额到 Skill。

## 相关资料

- [市场官方规则](https://docs.screeps.com/market.html)
- [`docs/api/screeps-api.md`](../../docs/api/screeps-api.md)
- [`AGENTS.md`](../../AGENTS.md)
