# 一次性探针

这里放临时写的 `console` 表达式探针文件。除本 `README.md` 外，本目录内容均已在 `.gitignore` 中忽略、不会入库（严禁强行 `git add` 任何 `.js` 探针文件）；排查完毕建议及时删除，或仅保留不含凭证与私有数据的通用只读片段。

## 先看内置只读命令够不够

能用 0 console 额度的内置命令回答的问题（CLI 与 MCP `screeps_<命令>` 同源），就不必写探针：

| 想看什么 | 命令 |
|---|---|
| 房间现场：`creep` 位置/耐久/疲劳、建筑耐久与库存、工地、墓碑 | `room W1N1 --objects --filter type=creep --fields name,x,y,hits,fatigue` |
| 房间摘要：控制器（Controller）、仓库（Storage）/终端（Terminal）/实验室（Lab）/工厂（Factory）/核弹发射井（Nuker）详情、建筑计数、敌方 `creep` | `room W1N1,W2N2` |
| 帝国 / `Shard` 资源与 Boost 库存盘点 | `stock [room] --shard shard2,shard3,shardX [--resource energy,X,ops] [--boosts] [--all-shards]` |
| 市场挂单、盘口、近期成交与活跃资源索引 | `market [--resource energy,X,ops] [--index] [--limit 5] [--all-shards]` |
| 信用点（Credits）资金流水与按类型汇总 | `money [--page 0]` |
| `Memory` 子树 / 体积排行 | `memory rooms.W1N1` / `memory --stats` |
| `Segment`（如 Grafana 段 99，自动 JSON 解码） | `segment --id 99 --stats --shard shard2,shard3,shardX` |
| 某个 `tick` 房间里发生了什么（通知/报错只给了 `tick`） | `history W1N1 --tick <tick> [--to <tick>] [--changed hits,store] [--best-effort] [--source auto\|official\|archive]` / `incident W1N1 --tick <tick> [--to <tick>] [--source auto\|official\|archive]`（`shardSeason` 官服 404 时默认自动回退 `defaul.to/s12` 归档） |
| 官方房间统计：采集、孵化、`creep` 损失 | `overview W1N1 --interval 180`；拿到 `tick` 想看那一刻：`overview W1N1 --tick 77950310`（自动选能覆盖它的最细一档） |
| 全服 `Shard` 实时 `mspt` 耗时与官方 API 状态（免鉴权） | `server-status [--shard shard2,shardSeason] [--range 24h\|7d\|30d]` |
| 线上代码模块核对与本地产物 SHA-256 校验 | `code [--branch <name>] [--verify dist/]` |
| bot 现在在打什么 / 有没有新报错 | `logs --errors --duration 60`（只订阅 console 事件流，不发表达式；去掉 `--errors` 看全部，`--grep <关键词>` 看某个模块） |
| 外部无侵入 CPU 采样（0 游戏内 CPU） | `cpu --duration 20` |
| WebSocket 零轮询实时事件监听与触发 | `watch --room W1N1 --on hostile-enter,creep-die,structure-destroyed --timeout 15m` |

`room --objects` 读的是官方房间对象接口：不需要视野，也不占 `console` 额度（360 次/小时）。

只有要读 bot 的运行时状态（`global` 上的对象、bot 自己的方法、本 `tick` 的缓存）时，才需要写探针。

## 运行

在任何目录下都可以只写探针名，工具先按原样找文件，找不到再到本目录找，`.js` 可以省略：

```bash
node bin/screeps-assistant.js console --file my-probe --arg room=W1N1 --arg limit=5 --target main --shard shard2
```

## 编写、只读与清理约定

- **默认零副作用只读**：排查探针应只读状态，不得修改 `Memory`、`Segment` 或调用建筑、`creep`、市场等写入与 Intent 方法。确需写入类探针时，必须先获得用户明确授权并加 `--retry 0`。
- **超长脚本自动分段传输**：单次 `console` 超过约 680 字节时自动走安全分段（`transport=auto` 中长脚本优先纯 `global` 分段，不消耗 `POST /api/user/memory` 额度；超长脚本自动降级）；仅 `--raw` / `--repeat` 受单条 1024 字符限制。
- **参数注入**：支持 `--arg 名=值`（可重复，值优先按 JSON 解析）向探针注入变量，避免复制多份探针文件。
- **返回值写法**：最后一个表达式的值就是返回值，不要写顶层 `return`（eval 下是语法错误），需要多条语句时包成 `(() => { ...; return x; })()`。
- **用完清理与禁止入库**：临时探针用完即删；任何 `.js` 探针文件都不得提交进仓库。
