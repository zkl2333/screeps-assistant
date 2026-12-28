'use strict';

const assert = require('node:assert/strict');
const {COMMAND_BY_NAME, COMMAND_TABLE, flagName, tableFlags} = require('../src/commands');
const {COMMANDS, BOOLEAN_FLAGS, VALUE_FLAGS, commandArgs, helpText, parseArgs} = require('../src/cli/args');
const {rankFastRooms, scanRooms, scanRoomsFast, summarizeMapStats} = require('../src/map/query');

// 命令表是 CLI 和 MCP 的唯一来源：名字唯一、每个命令都有处理函数说明。
assert.equal(new Set(COMMAND_TABLE.map(command => command.name)).size, COMMAND_TABLE.length);
for (const command of COMMAND_TABLE) {
  assert.equal(typeof command.run, 'function', `${command.name} 缺少 run`);
  assert.ok(command.description?.length > 0, `${command.name} 缺少 description`);
  assert.equal(COMMAND_BY_NAME[command.name], command);
}

// CLI 的命令列表 = 命令表 + console/tools/inbox/help；每个命令都能通过参数校验。
assert.deepEqual(COMMANDS, [...COMMAND_TABLE.map(command => command.name), 'console', 'tools', 'inbox', 'help']);
for (const command of COMMAND_TABLE) {
  assert.doesNotThrow(() => commandArgs([command.name]), `${command.name} 未被 CLI 接受`);
}

// camelCase 键 ↔ kebab-case flag，两边一一对应，且 CLI 都认得。
assert.equal(flagName('allShards'), 'all-shards');
assert.equal(flagName('summaryOnly'), 'summary-only');
assert.equal(flagName('cacheTtl'), 'cache-ttl');
assert.equal(flagName('noCache'), 'no-cache');
assert.equal(flagName('room'), 'room');

const {booleans, values} = tableFlags();
for (const flag of booleans) assert.ok(BOOLEAN_FLAGS.has(flag), `--${flag} 应是布尔 flag`);
for (const flag of values) assert.ok(VALUE_FLAGS.has(flag), `--${flag} 应是带值 flag`);

// 命令表里的参数写成 flag 都能解析出来，不需要再单独维护 KNOWN_FLAGS。
assert.deepEqual(parseArgs(['logs', '--all-shards', '--limit', '50']), {_: [], 'all-shards': true, limit: '50', command: 'logs'});
assert.deepEqual(parseArgs(['map', '--summary-only', '--cache-ttl', '1000']), {_: [], 'summary-only': true, 'cache-ttl': '1000', command: 'map'});
assert.deepEqual(parseArgs(['map', '--around', 'W1N1', '--radius', '2']), {_: [], around: 'W1N1', radius: '2', command: 'map'});

// 只有 console、tools、inbox 和 help 是表外的，别把表外命令漏掉。
assert.deepEqual(COMMANDS.filter(name => !COMMAND_BY_NAME[name]).sort(), ['console', 'help', 'inbox', 'tools']);

// status 之前只有 MCP 有，现在 CLI 也支持，help 里要能看到。
assert.ok(COMMAND_BY_NAME.status);
assert.doesNotThrow(() => commandArgs(['status']));
assert.match(helpText(), /status\s+检查目标和本地凭证配置/);

// 房间类命令的位置参数只声明一次，CLI 靠它把 `room W1N1` 对上 room。
for (const name of ['room', 'overview', 'history']) {
  assert.equal(COMMAND_BY_NAME[name].params.room.positional, true, `${name} 的 room 应是位置参数`);
  assert.equal(COMMAND_BY_NAME[name].params.room.required, true, `${name} 的 room 应必填`);
}
assert.equal(COMMAND_BY_NAME.memory.params.path.positional, true);
assert.equal(COMMAND_BY_NAME.segment.params.id.mcpRequired, undefined);

// summary 也支持 --branch 覆盖代码分支（原先在 bin 里单独透传，现在走命令表）。
assert.deepEqual(parseArgs(['summary', '--branch', 'default']), {_: [], branch: 'default', command: 'summary'});
assert.equal(COMMAND_BY_NAME.summary.params.branch.type, 'string');
assert.equal(COMMAND_BY_NAME.code.params.branch.type, 'string');

// messages 不带参数看索引，带用户名看整段对话；respondent 是可选位置参数。
assert.deepEqual(parseArgs(['messages', 'squisher']), {_: ['squisher'], command: 'messages'});
assert.deepEqual(parseArgs(['messages']), {_: [], command: 'messages'});
assert.equal(COMMAND_BY_NAME.messages.params.respondent.positional, true);
assert.notEqual(COMMAND_BY_NAME.messages.params.respondent.required, true);

// history/incident 的 --source 与新增 server-status 命令在命令表统一声明。
assert.deepEqual(COMMAND_BY_NAME.history.params.source.enum, ['auto', 'official', 'archive']);
assert.deepEqual(COMMAND_BY_NAME.incident.params.source.enum, ['auto', 'official', 'archive']);
assert.ok(COMMAND_BY_NAME['server-status']);
assert.equal(COMMAND_BY_NAME['server-status'].params.shard.type, 'string');
assert.deepEqual(COMMAND_BY_NAME['server-status'].params.range.enum, ['24h', '7d', '30d']);
assert.doesNotThrow(() => commandArgs(['server-status', '--shard', 'shard2', '--range', '24h']));
assert.match(helpText(), /server-status\s+/);

// map 命令支持 --fast 参数（CLI 与命令表一致）。
assert.equal(COMMAND_BY_NAME.map.params.fast.type, 'boolean');
assert.ok(BOOLEAN_FLAGS.has('fast'));
assert.deepEqual(parseArgs(['map', '--around', 'W19N28', '--radius', '5', '--fast', '--rank', '--summary-only']), {
  _: [],
  around: 'W19N28',
  radius: '5',
  fast: true,
  rank: true,
  'summary-only': true,
  command: 'map',
});

// 异步单元测试：summarizeMapStats / rankFastRooms / scanRoomsFast / scanRooms(--fast)
let asyncDone = false;
process.on('exit', () => {
  if (!asyncDone) {
    console.error('命令表异步测试未完成');
    process.exitCode = 1;
  }
});

(async () => {
  // 反例 1：radius=5（121 间房）超过单批 100 上限时切成 2 批（100 + 21），合并 stats/users；
  // 某房间在 stats 中缺失、或 users 缺对应 userId 时不抛 TypeError，回退保留原始 userId。
  const calls = [];
  const mockApi = {
    async gameMapStats(rooms, statName, shard) {
      calls.push({count: rooms.length, statName, shard, rooms: [...rooms]});
      if (calls.length === 1) {
        return {
          ok: 1,
          gameTime: 585822,
          stats: {
            [rooms[0]]: {
              status: 'normal',
              own: {user: 'u-alice', level: 7},
              reserve: {user: 'u-alice', endTime: 589000},
              sign: {user: 'u-missing-sign', text: 'hello', time: 170719},
              minerals0: {type: 'X', density: 2},
            },
            [rooms[1]]: {
              status: 'closed',
            },
          },
          users: {
            'u-alice': {_id: 'u-alice', username: 'alice'},
          },
        };
      }
      return {
        ok: 1,
        gameTime: 585825,
        stats: {
          [rooms[0]]: {
            status: 'normal',
            own: {user: 'u-missing-owner', level: 3},
            minerals0: {type: 'H', density: 4},
          },
        },
        users: {},
      };
    },
    async version() { throw new Error('fast 模式不应调用 api.version'); },
    async gameRoomStatus() { throw new Error('fast 模式不应调用 api.gameRoomStatus'); },
    async gameRoomObjects() { throw new Error('fast 模式不应调用 api.gameRoomObjects'); },
    async gameRoomTerrainUnencoded() { throw new Error('fast 模式不应调用 api.gameRoomTerrainUnencoded'); },
  };
  const mockDeps = {
    context: async () => ({target: 'main', config: {server: 'main'}, shard: 'shard2', api: mockApi}),
  };

  const fastScan = await scanRooms({around: 'W19N28', radius: 5, fast: true, rank: true}, mockDeps);
  assert.equal(calls.length, 2, '121 间房必须切成 2 批');
  assert.deepEqual(calls.map(c => c.count), [100, 21], '两批数量应为 100 + 21');
  assert.deepEqual(calls.map(c => c.statName), ['minerals0', 'minerals0']);
  assert.deepEqual(calls.map(c => c.shard), ['shard2', 'shard2']);
  assert.equal(fastScan.mode, 'fast');
  assert.equal(fastScan.gameTime, 585825);
  assert.equal(fastScan.results.length, 121);
  assert.equal(fastScan.fastRank, true);
  assert.equal(fastScan.ranked.length, 121);
  assert.equal(fastScan.ranked[0].fastRank, true);

  const byRoom = Object.fromEntries(fastScan.results.map(item => [item.value.room, item.value]));
  const firstBatchRoom = calls[0].rooms[0];
  const closedRoom = calls[0].rooms[1];
  const missingRoom = calls[0].rooms[2];
  const secondBatchRoom = calls[1].rooms[0];

  assert.deepEqual(byRoom[firstBatchRoom], {
    room: firstBatchRoom,
    status: 'normal',
    owner: 'alice',
    rcl: 7,
    reservedBy: 'alice',
    mineral: 'X',
    mineralDensity: 2,
    safeMode: false,
    isPowerEnabled: false,
    sign: {username: 'u-missing-sign', text: 'hello', time: 170719},
  });
  assert.equal(byRoom[closedRoom].status, 'closed');
  assert.equal(byRoom[missingRoom].status, 'unknown', 'stats 缺失的房间不应报错，回退 unknown');
  assert.equal(byRoom[missingRoom].owner, null);
  assert.equal(byRoom[missingRoom].mineral, null);
  assert.equal(byRoom[secondBatchRoom].owner, 'u-missing-owner', 'users 缺对应 userId 时回退原始 userId');
  assert.equal(byRoom[secondBatchRoom].rcl, 3);
  assert.equal(byRoom[secondBatchRoom].mineral, 'H');
  assert.equal(byRoom[secondBatchRoom].mineralDensity, 4);

  // 反例 2：own.level === 0（官方表示预定而非占领）与 own.level === 7 同时出现时，
  // 绝不能把 level === 0 误标为已占领主房。
  const summarized = summarizeMapStats(['W1N1', 'W1N2', 'W1N3', 'W1N4', 'W1N5'], {
    gameTime: 100,
    stats: {
      W1N1: {status: 'normal', own: {user: 'u1', level: 0}, minerals0: {type: 'X', density: 3}},
      W1N2: {status: 'normal', own: {user: 'u2', level: 7}, safeMode: 120, isPowerEnabled: true, minerals0: {type: 'H', density: 1}},
      W1N3: {status: 'normal', reserve: {user: 'u3', endTime: 200}, minerals0: {type: 'X', density: 1}},
      W1N4: {status: 'normal', minerals0: {type: 'O', density: 2}},
      W1N5: {status: 'closed'},
    },
    users: {
      u1: {username: 'reserver0'},
      u2: {username: 'owner7'},
      u3: {username: 'reserver3'},
    },
  });
  const sMap = Object.fromEntries(summarized.results.map(r => [r.value.room, r.value]));
  assert.equal(sMap.W1N1.owner, null, 'own.level === 0 不得标记 owner');
  assert.equal(sMap.W1N1.rcl, null, 'own.level === 0 不得标记 rcl');
  assert.equal(sMap.W1N1.reservedBy, 'reserver0', 'own.level === 0 应归入 reservedBy');
  assert.equal(sMap.W1N2.owner, 'owner7');
  assert.equal(sMap.W1N2.rcl, 7);
  assert.equal(sMap.W1N2.safeMode, true);
  assert.equal(sMap.W1N2.isPowerEnabled, true);
  assert.equal(sMap.W1N3.owner, null);
  assert.equal(sMap.W1N3.reservedBy, 'reserver3');
  assert.deepEqual(summarized.summary, {
    rooms: 5,
    normal: 4,
    closed: 1,
    owned: 1,
    reserved: 2,
    unowned: 2,
    minerals: {X: 2, H: 1, O: 1},
  });

  // 轻量排序：无主 normal + X 矿排最前，已占领与 closed 靠后
  const ranked = rankFastRooms(summarized.results);
  assert.equal(ranked[0].room, 'W1N4', '无主 normal 房应优先');
  assert.equal(ranked[ranked.length - 1].room, 'W1N5', 'closed 房应垫底');
  assert.ok(ranked.every(item => item.fastRank === true));

  // scanRoomsFast 缺少范围参数时报错
  await assert.rejects(() => scanRoomsFast({}, mockDeps), /指定扫描范围/);

  // map.run({fast: true, summaryOnly: true, rank: true}) 保留 mode / gameTime / fastRank / ranked，且省略 results
  calls.length = 0;
  const summaryOnlyOut = await COMMAND_BY_NAME.map.run(
    {around: 'W19N28', radius: 1, fast: true, summaryOnly: true, rank: true},
    mockDeps,
  );
  assert.equal(summaryOnlyOut.mode, 'fast');
  assert.equal(summaryOnlyOut.gameTime, 585822);
  assert.equal(summaryOnlyOut.fastRank, true);
  assert.ok(Array.isArray(summaryOnlyOut.ranked));
  assert.equal('results' in summaryOnlyOut, false);

  console.log('命令表测试通过');
})().then(() => {
  asyncDone = true;
});
