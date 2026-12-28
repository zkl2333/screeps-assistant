'use strict';

/**
 * 命令表：查询命令只在这里登记一次，CLI（bin/screeps-assistant.js）和 MCP（src/mcp/server.mjs）都从这里生成。
 *
 * - 命令名就是 CLI 子命令名，MCP 工具名统一为 `screeps_<命令名>`。
 * - 参数键用 camelCase，即 MCP 的参数名；CLI flag 是它的 kebab-case 形式（allShards → --all-shards）。
 * - run 收到的 options 已经带上 target / shard / account；CLI 传进来的数值是字符串，MCP 是数字，处理函数两种都接受。
 * - console 带请求 ID、重试和连拍，两边各自有专用实现，不在本表。
 *
 * 参数字段：type（room / string / integer / boolean）、description、
 * positional（CLI 可写成第一个位置参数）、required（必填；CLI 只强制位置参数，其余交给处理函数报错）、
 * mcpRequired（只在 MCP 里必填）、min / max（整数范围）、mcpMax（MCP 里更低的上限，阻塞类调用用）。
 */

const queries = require('./api/queries');
const cpu = require('./api/cpu');
const logs = require('./api/logs');
const watch = require('./api/watch');
const {readWorld, scanRooms} = require('./map/query');

const ROOM = {type: 'room', required: true, positional: true, description: '房间名，例如 W1N1'};

const COMMAND_TABLE = [
  {
    name: 'summary',
    description: '账号、游戏时间、己方房间、分片和代码模块一屏摘要（支持 --all-shards 或逗号多 shard）。',
    params: {
      branch: {type: 'string', description: '代码分支覆盖，省略时用目标配置的分支'},
      allShards: {type: 'boolean', description: '汇总目标服务器全部分片'},
    },
    run: options => queries.getSummary(options),
  },
  {
    name: 'account',
    description: '账号概况，含 GCL 阶梯解析。',
    run: options => queries.getAccount(options),
  },
  {
    name: 'rooms',
    description: '当前分片（或 --all-shards / 多分片）的己方房间列表。',
    params: {
      allShards: {type: 'boolean', description: '汇总目标服务器全部分片'},
    },
    run: options => queries.listRooms(options),
  },
  {
    name: 'room',
    description: '房间现场摘要（控制器、storage/terminal/lab/factory/nuker 详情、建筑与敌我 creep，支持逗号多房间）；objects 为 true 时返回全部原样对象（不需要视野，不占 console 额度）。',
    params: {
      room: ROOM,
      objects: {type: 'boolean', description: '返回全部原样对象，而不是摘要'},
      ascii: {type: 'boolean', description: '输出地形 + 建筑 + 敌我 creep 叠加的 50x50 ASCII 战局图'},
    },
    run: options => (options.objects ? queries.getRoomObjects(options) : queries.getRoom(options)),
  },
  {
    name: 'stock',
    description: '帝国/分片资源与设施盘点（storage/terminal/lab/factory 全库存，0 console 额度）；省略房间即查分片全部己方房间。',
    params: {
      room: {type: 'room', positional: true, description: '可选：单个或逗号分隔房间名；省略查全分片己方房间'},
      resource: {type: 'string', description: '可选：只看指定资源，多个用逗号分隔（例如 energy,XGH2O,ops）'},
      boosts: {type: 'boolean', description: '只统计 T1/T2/T3 Boost 化合物'},
      allShards: {type: 'boolean', description: '跨全部分片汇总'},
    },
    run: options => queries.getStock(options),
  },
  {
    name: 'overview',
    description: '官方房间统计（采集、建造维修、孵化、升级、creep 产出与损失等），每格带估算的 tick 范围。',
    params: {
      room: ROOM,
      interval: {type: 'integer', description: '每格分钟数：8、180 或 1440，默认 8'},
      stat: {type: 'string', description: '只看这一项统计，例如 energyHarvested'},
      tick: {type: 'integer', min: 0, description: '只留覆盖该 tick 的那一格；不给 interval 时自动选能覆盖它的最细一档'},
    },
    run: options => queries.getRoomStats(options),
  },
  {
    name: 'history',
    description: '官方房间回放（任意房间可查，不需要视野，约 19 天内；shardSeason 官服 404 时默认回退 defaul.to/s12 归档）：只给 tick 还原那一刻的房间现场；再给 to 列出 (tick, to] 内每个对象的变化（最多 1000 tick）。',
    params: {
      room: ROOM,
      tick: {type: 'integer', min: 0, mcpRequired: true, description: '要还原的 tick（处理完该 tick 后的现场）'},
      to: {type: 'integer', min: 0, description: '变化记录的结束 tick，必须大于 tick'},
      changed: {type: 'string', description: '只保留 changes 里含指定键的记录并裁剪 changes（逗号分隔，例如 hits,store），需配合 to 使用'},
      bestEffort: {type: 'boolean', description: '容错模式：自动截断未落盘的最新块并跳过缺失 404 块'},
      source: {type: 'string', enum: ['auto', 'official', 'archive'], description: '回放数据源：auto（默认，shardSeason 官服 404 时自动回退归档）、official（仅官服）、archive（仅 defaul.to/s12 归档，仅支持 shardSeason）'},
    },
    run: options => queries.getRoomHistory(options),
  },
  {
    name: 'incident',
    description: '战后/异常时间线拼接：自动聚合 history 关键掉血/摧毁/墓碑事件与 overview 损失格，按 tick 排序（shardSeason 支持 defaul.to/s12 归档回退）。',
    params: {
      room: ROOM,
      tick: {type: 'integer', min: 0, mcpRequired: true, description: '起始 tick'},
      to: {type: 'integer', min: 0, description: '结束 tick（省略时默认 tick + 100，最多相隔 1000）'},
      source: {type: 'string', enum: ['auto', 'official', 'archive'], description: '回放数据源：auto（默认，shardSeason 官服 404 时自动回退归档）、official（仅官服）、archive（仅 defaul.to/s12 归档，仅支持 shardSeason）'},
    },
    run: options => queries.getIncident(options),
  },
  {
    name: 'cpu',
    description: '订阅 WebSocket cpu 频道做外部无侵入采样（0 游戏内 CPU），统计均值、P50/P95/Max 与 Memory 占用。',
    params: {
      duration: {type: 'integer', min: 1, max: 600, mcpMax: 60, description: '采样秒数，默认 20'},
      limit: {type: 'integer', min: 1, max: 5000, description: '最多采样条数，默认 200'},
    },
    run: (options, deps) => cpu.collectCpu(options, deps),
  },
  {
    name: 'logs',
    description: '订阅 console 事件流，听 bot 自己打印的日志：只听不发表达式，不占 console 额度，没有历史；调用会阻塞到 duration 结束或收满 limit。',
    params: {
      duration: {type: 'integer', min: 1, max: 600, mcpMax: 60, description: '监听秒数，默认 30'},
      grep: {type: 'string', description: '只留包含该关键词的行（不区分大小写）'},
      errors: {type: 'boolean', description: '只看报错'},
      allShards: {type: 'boolean', description: '收所有分片的日志，而不只是目标分片'},
      limit: {type: 'integer', min: 1, max: 5000, description: '最多收集多少行，默认 200'},
    },
    run: (options, deps) => logs.collectLogs(options, deps),
  },
  {
    name: 'watch',
    description: '实时事件订阅与触发器（全走 WebSocket，0 轮询、0 console 额度）：可组合监听房间战局（creep 进出/阵亡/敌情/拆毁/掉血/核弹）、Memory 路径变化、console 日志报错、代码上线、私信与 CPU 告警；命中即刻返回唤醒调用方。',
    params: {
      room: {type: 'room', description: '监听的房间名，支持逗号多房（如 E49N36,E48N32），不需要视野'},
      on: {type: 'string', description: '房间事件类型（逗号分隔）：creep-enter,creep-leave,creep-die,hostile-enter,hostile-cleared,structure-destroyed,damage,low-hp,nuke,controller,all'},
      memory: {type: 'string', description: '监听的 Memory 路径（逗号多个），例如 missions.loot:E49N34'},
      until: {type: 'string', description: '配合 memory 使用的值匹配条件，例如 groups.a.phase=engage'},
      console: {type: 'boolean', description: '订阅 console 日志流'},
      grep: {type: 'string', description: 'console 日志关键词过滤（不区分大小写，自动开启 console 订阅）'},
      errors: {type: 'boolean', description: '只看 console 报错（自动开启 console 订阅）'},
      code: {type: 'boolean', description: '订阅代码部署更新推送（CI 上线瞬间触发）'},
      messages: {type: 'boolean', description: '订阅游戏内新私信推送'},
      cpuAbove: {type: 'string', description: '订阅 CPU 频道，单 tick CPU >= 该数值时触发'},
      match: {type: 'string', description: '事件字段过滤（支持 = != | ^= *= < <= > >=，例如 name^=Assault_|type=spawn）'},
      hpBelow: {type: 'string', description: 'low-hp 血量阈值：<=1 表示比例（默认 0.5），>1 表示绝对值'},
      checkInitial: {type: 'boolean', description: '同时检查首帧快照（若目标已在房或条件已满足则立即触发）'},
      allShards: {type: 'boolean', description: 'console 订阅接收全部分片'},
      timeout: {type: 'integer', min: 1, max: 7200, mcpMax: 60, description: '等待超时秒数（CLI 支持 15m/1h，默认 300；MCP 封顶 60）'},
      count: {type: 'integer', min: 1, max: 10000, description: '命中满 N 条事件后退出（默认 1，即单次唤醒触发器）'},
      cooldown: {type: 'integer', min: 0, max: 3600, description: '同类事件防抖冷却秒数（默认 0）'},
    },
    run: (options, deps) => watch.watchEvents(options, deps),
  },
  {
    name: 'memory',
    description: '按路径读 Memory，返回解码后的值；省略路径读整个 Memory（支持 --stats 占量统计与多分片）。',
    params: {
      path: {type: 'string', positional: true, mcpRequired: true, description: 'Memory 路径，例如 rooms.W1N1'},
      stats: {type: 'boolean', description: '统计各子键 JSON 字节占用排行（外部计算，0 游戏内 CPU）'},
      allShards: {type: 'boolean', description: '汇总目标服务器全部分片'},
    },
    run: options => queries.getMemory(options),
  },
  {
    name: 'segment',
    description: '读 Memory Segment（默认自动 JSON 解码，支持 --stats 体积占比与多分片）。',
    params: {
      id: {type: 'string', required: true, description: 'Segment ID，多个用逗号分隔，例如 0,1 或 99'},
      raw: {type: 'boolean', description: '保持原始字符串，不自动 JSON.parse'},
      stats: {type: 'boolean', description: '附带各 Segment 字节大小与 100KB 上限占比'},
      allShards: {type: 'boolean', description: '汇总目标服务器全部分片'},
    },
    run: options => queries.getSegment(options),
  },
  {
    name: 'code',
    description: '线上代码模块列表；传 verify 时可与本地构建产物逐模块比对大小与 SHA-256 哈希。',
    params: {
      branch: {type: 'string', description: '代码分支，省略时用目标配置的分支'},
      verify: {type: 'string', description: '本地构建产物文件或目录路径（例如 dist/ 或 dist/main.js）'},
    },
    run: options => queries.getCode(options),
  },
  {
    name: 'market',
    description: '市场查询：默认返回己方挂单；传 resource（支持逗号多品）看盘口摘要与近期成交；传 index 看全服活跃资源。',
    params: {
      resource: {type: 'string', description: '资源名，支持逗号多个，例如 energy,X,ops,pixel'},
      index: {type: 'boolean', description: '只看当前分片有挂单的资源种类与挂单数'},
      limit: {type: 'integer', min: 1, max: 50, description: '买卖盘各展示前几档，默认 5'},
      allShards: {type: 'boolean', description: '汇总目标服务器全部分片'},
    },
    run: options => queries.getMarketOrders(options),
  },
  {
    name: 'pvp',
    description: '最近 PVP 交火房间（experimentalPvp），按最近交火时间降序并附带距今 tick。',
    params: {
      interval: {type: 'integer', min: 1, description: '回溯 tick 窗口，默认 100'},
      allShards: {type: 'boolean', description: '看所有分片，而不只是当前分片'},
    },
    run: options => queries.getPvp(options),
  },
  {
    name: 'nukes',
    description: '正在飞行的核弹列表（experimentalNukes），按落地时间升序并附带剩余 tick。',
    params: {
      allShards: {type: 'boolean', description: '看所有分片，而不只是当前分片'},
    },
    run: options => queries.getNukes(options),
  },
  {
    name: 'money',
    description: 'Credit 资金流水（市场成交、手续费等），支持 page 分页与按类型汇总净变化。',
    params: {
      page: {type: 'integer', min: 0, description: '页码（从 0 开始，默认 0）'},
    },
    run: options => queries.getMoneyHistory(options),
  },
  {
    name: 'player',
    description: '按用户名查询其他玩家的公开信息（GCL、Power、CPU 与徽章）。',
    params: {
      username: {type: 'string', positional: true, required: true, mcpRequired: true, description: '玩家用户名'},
    },
    run: options => queries.findPlayer(options),
  },
  {
    name: 'messages',
    description: '不带参数：游戏内消息未读数与消息索引；带对方用户名（或用户 id）：读该对话的完整往来。纯读，不会把消息标记为已读。',
    params: {
      respondent: {type: 'string', positional: true, description: '对话对方：用户名，或用户 id'},
    },
    run: options => (options.respondent ? queries.getMessageThread(options) : queries.getMessages(options)),
  },
  {
    name: 'shards',
    description: '目标服务器的分片信息；传 cpu 时附带账号各分片 CPU 配额分配（只读）。',
    params: {
      cpu: {type: 'boolean', description: '附带账号各分片 CPU 配额分配'},
    },
    run: options => queries.listShards(options),
  },
  {
    name: 'world',
    description: '环境概况：赛季能力、反应堆支持、分片、世界尺寸和游戏时间。',
    run: options => readWorld(options),
  },
  {
    name: 'map',
    description: '地图分析：地形、出口、房间状态与对象分类；扫描范围用 room、rooms、around（配合 radius）或 all 之一指定。',
    params: {
      room: {type: 'room', description: '扫描单个房间'},
      rooms: {type: 'string', description: '扫描多个房间，逗号分隔'},
      around: {type: 'room', description: '扫描该房间周围的房间'},
      radius: {type: 'integer', min: 1, description: 'around 的半径，默认 1'},
      all: {type: 'boolean', description: '扫描整个世界（房间多时很慢）'},
      concurrency: {type: 'integer', min: 1, description: '并发数，默认 4'},
      cacheTtl: {type: 'integer', min: 1, description: '地形缓存有效期（毫秒），省略为永久缓存'},
      noCache: {type: 'boolean', description: '不用地形缓存'},
      summaryOnly: {type: 'boolean', description: '只返回范围汇总，不返回逐房间结果'},
      rank: {type: 'boolean', description: '按双 Source、平原比例、矿物等对扫描房间打分排序'},
      fast: {type: 'boolean', description: '快速模式：调用 /api/game/map-stats 批量拉取房间状态、归属、RCL、预定与原矿（单请求百房，不拉地形与逐房对象，防触发 API 限流）'},
    },
    run: async (options, deps) => {
      const scan = await scanRooms(options, deps);
      if (!options.summaryOnly) return scan;
      const out = {target: scan.target, shard: scan.shard, summary: scan.summary};
      if (scan.mode !== undefined) out.mode = scan.mode;
      if (scan.gameTime !== undefined) out.gameTime = scan.gameTime;
      if (scan.fastRank !== undefined) out.fastRank = scan.fastRank;
      if (scan.ranked) out.ranked = scan.ranked;
      return out;
    },
  },
  {
    name: 'status',
    description: '检查目标和本地凭证配置是否可用；不联网，不返回凭证内容；传 ping 时联网诊断连通性与 tick 推进。',
    params: {
      ping: {type: 'boolean', description: '联网检查 /api/version、鉴权与 tick 是否推进'},
    },
    run: options => queries.getStatus(options),
  },
  {
    name: 'server-status',
    description: '查询全服 Shard 实时 mspt 耗时、tick、停顿/慢标记及官方 API 探针状态（消费 screeps.defaul.to/status，免鉴权）；支持 --shard 过滤与 --range 拉取区间统计。',
    params: {
      shard: {type: 'string', description: '按 Shard 名过滤，多个用逗号分隔，例如 shard2,shardSeason'},
      range: {type: 'string', enum: ['24h', '7d', '30d'], description: '可选时间窗口，拉取历史 mspt 分布统计与事故记录：24h、7d 或 30d'},
    },
    run: options => queries.getServerStatus(options),
  },
];

const COMMAND_BY_NAME = Object.fromEntries(COMMAND_TABLE.map(command => [command.name, command]));

/** camelCase 参数键 → CLI flag 名：allShards → all-shards。 */
function flagName(key) {
  return key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
}

/** 命令表里所有参数的 CLI flag，按布尔 / 带值分开。 */
function tableFlags() {
  const booleans = new Set();
  const values = new Set();
  for (const command of COMMAND_TABLE) {
    for (const [key, param] of Object.entries(command.params || {})) {
      (param.type === 'boolean' ? booleans : values).add(flagName(key));
    }
  }
  return {booleans, values};
}

module.exports = {COMMAND_BY_NAME, COMMAND_TABLE, flagName, tableFlags};
