'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  extractShardInfo,
  extractUserRooms,
  gclProgress,
  objectSummary,
  patchSeasonHistory,
  readSummary,
  resolveConfigFile,
  resolveServerConfig,
  resolveShards,
  resolveTarget,
  sanitizeUrl,
} = require('../src/api/client');
const clientModule = require('../src/api/client');

// 内置目标不依赖本机 .screeps.yml：传一个不存在的配置路径。
const NO_CONFIG = path.join(os.tmpdir(), `screeps-assistant-no-config-${process.pid}.yml`);
assert.equal(resolveTarget({target: 'main'}, NO_CONFIG).shard, 'shard2');
assert.equal(resolveTarget({target: 'season'}, NO_CONFIG).shard, 'shardSeason');
assert.equal(resolveTarget({target: 'main', shard: 'shardX'}, NO_CONFIG).shard, 'shardX');
assert.throws(() => resolveTarget({target: 'season', shard: 'shard2'}, NO_CONFIG), /不支持分片/);
assert.throws(() => resolveTarget({target: 'unknown'}, NO_CONFIG), /不支持目标：unknown。可选：main, ptr, season, pserver/);

// PTR 是正式服的测试环境：分片是正式服的子集，默认分片和代码分支与正式服一致。
const mainTarget = resolveTarget({target: 'main'}, NO_CONFIG);
const ptrTarget = resolveTarget({target: 'ptr'}, NO_CONFIG);
assert.equal(ptrTarget.config.server, 'ptr');
assert.ok(ptrTarget.config.shards.every(shard => mainTarget.config.shards.includes(shard)));
assert.equal(ptrTarget.shard, mainTarget.shard);
assert.equal(ptrTarget.config.codeBranch, mainTarget.config.codeBranch);

// GCL 阶梯：常量来自 @screeps/common，数值本身由 package-lock 保证，此处只测公式逻辑，
// 期望值用同一常量构造——等级边界在 GCL_MULTIPLY * n^GCL_POW 处，取整方向 floor，边界上 progress 归零。
const {GCL_MULTIPLY} = require('@screeps/common/lib/constants');
assert.equal(gclProgress(GCL_MULTIPLY - 0.01).level, 1);
const level2 = gclProgress(GCL_MULTIPLY);
assert.equal(level2.level, 2);
assert.ok(Math.abs(level2.progress) < 1e-6);
assert.equal(gclProgress(-1), null);
assert.equal(gclProgress(undefined), null);
assert.equal(gclProgress('abc'), null);

// 己方房间：房间级计数与 own* 一致；spawning / storage 仍为己方。
const ownRoom = objectSummary([
  {type: 'controller', level: 4, x: 10, y: 10, user: 'me'},
  {type: 'spawn', user: 'me', spawning: {name: 'worker'}},
  {type: 'tower', user: 'me'},
  {type: 'tower', user: 'me'},
  {type: 'lab', user: 'me'},
  {type: 'factory', user: 'me'},
  {type: 'storage', user: 'me', store: {energy: 123}},
  {type: 'portal', x: 1, y: 2, destination: {room: 'E1N1', shard: 'shardX'}},
  {type: 'creep', user: 'me', name: 'a', x: 3, y: 4, body: [{type: 'move'}]},
  {type: 'creep', user: 'enemy', name: 'b', x: 5, y: 6, body: [{type: 'attack'}]},
], 'me');
assert.equal(ownRoom.rcl, 4);
assert.equal(ownRoom.storageEnergy, 123);
assert.deepEqual(ownRoom.spawning, ['worker']);
assert.equal(ownRoom.spawns, 1);
assert.equal(ownRoom.ownSpawns, 1);
assert.equal(ownRoom.towers, 2);
assert.equal(ownRoom.ownTowers, 2);
assert.equal(ownRoom.labs, 1);
assert.equal(ownRoom.ownLabs, 1);
assert.equal(ownRoom.factories, 1);
assert.equal(ownRoom.ownFactories, 1);
assert.equal(ownRoom.ownCreeps.length, 1);
assert.equal(ownRoom.hostileCreeps.length, 1);
assert.equal(ownRoom.portals.length, 1);

// 敌方房间：towers/spawns 等为房间级（含敌方），own* 为 0；storageEnergy 仍只看己方。
const enemyRoom = objectSummary([
  {type: 'controller', level: 6, x: 20, y: 20, user: 'enemy'},
  {type: 'spawn', user: 'enemy'},
  {type: 'tower', user: 'enemy'},
  {type: 'tower', user: 'enemy'},
  {type: 'tower', user: 'enemy'},
  {type: 'lab', user: 'enemy'},
  {type: 'lab', user: 'enemy'},
  {type: 'factory', user: 'enemy'},
  {type: 'storage', user: 'enemy', store: {energy: 999}},
  {type: 'creep', user: 'enemy', name: 'guard', x: 1, y: 1, body: [{type: 'attack'}]},
], 'me');
assert.equal(enemyRoom.rcl, 6);
assert.equal(enemyRoom.controller.owner, 'enemy');
assert.equal(enemyRoom.towers, 3);
assert.equal(enemyRoom.ownTowers, 0);
assert.equal(enemyRoom.spawns, 1);
assert.equal(enemyRoom.ownSpawns, 0);
assert.equal(enemyRoom.labs, 2);
assert.equal(enemyRoom.ownLabs, 0);
assert.equal(enemyRoom.factories, 1);
assert.equal(enemyRoom.ownFactories, 0);
assert.equal(enemyRoom.storageEnergy, undefined);
assert.deepEqual(enemyRoom.spawning, []);
assert.equal(enemyRoom.ownCreeps.length, 0);
assert.equal(enemyRoom.hostileCreeps.length, 1);

// 加深摘要：剩余寿命 ttl、玩家名、建筑血量统计、能量与矿源。
const richRoom = objectSummary([
  {type: 'controller', level: 5, x: 10, y: 10, user: 'me', downgradeTime: 15000},
  {type: 'spawn', user: 'me', hits: 5000, hitsMax: 5000, store: {energy: 300}, storeCapacityResource: {energy: 300}},
  {type: 'extension', user: 'me', hits: 500, hitsMax: 500, store: {energy: 50}, storeCapacityResource: {energy: 50}},
  {type: 'rampart', user: 'me', hits: 12000, hitsMax: 1000000},
  {type: 'rampart', user: 'me', hits: 8000, hitsMax: 1000000},
  {type: 'source', _id: 's1', x: 5, y: 6, energy: 2800, energyCapacity: 3000},
  {type: 'mineral', mineralType: 'O', mineralAmount: 42000},
  {type: 'creep', user: 'me', name: 'h1', x: 3, y: 4, hits: 200, hitsMax: 200, ageTime: 11200, body: [{type: 'work'}]},
  {type: 'creep', user: 'enemy', name: 'e1', x: 8, y: 9, hits: 100, hitsMax: 300, ageTime: 10500, body: [{type: 'attack'}]},
], 'me', {users: {me: {username: 'MeUser'}, enemy: {username: 'BadGuy'}}, gameTime: 10000});
assert.equal(richRoom.controller.ownerName, 'MeUser');
assert.equal(richRoom.controller.ticksToDowngrade, 5000);
assert.equal(richRoom.energyAvailable, 350);
assert.equal(richRoom.energyCapacityAvailable, 350);
assert.deepEqual(richRoom.structures.rampart, {count: 2, minHits: 8000, totalHits: 20000, totalMaxHits: 2000000});
assert.deepEqual(richRoom.sources, [{id: 's1', x: 5, y: 6, energy: 2800, energyCapacity: 3000}]);
assert.deepEqual(richRoom.mineral, {type: 'O', amount: 42000});
assert.equal(richRoom.ownCreeps[0].ttl, 1200);
assert.equal(richRoom.hostileCreeps[0].username, 'BadGuy');
assert.equal(richRoom.hostileCreeps[0].ttl, 500);

function writeFixture(contents) {
  const file = path.join(os.tmpdir(), `screeps-assistant-config-${Date.now()}-${Math.random().toString(16).slice(2)}.yml`);
  fs.writeFileSync(file, contents);
  return file;
}

const multiAccountFile = writeFixture(`
servers:
  main:
    url: https://screeps.com/
    token: "default-token"
    accounts:
      alt:
        token: "alt-token"
`);

try {
  assert.equal(resolveServerConfig('main', undefined, multiAccountFile).server.token, 'default-token');
  assert.equal(resolveServerConfig('main', 'alt', multiAccountFile).server.token, 'alt-token');
  assert.throws(() => resolveServerConfig('main', 'missing', multiAccountFile), /找不到账号 "missing"/);
} finally {
  fs.unlinkSync(multiAccountFile);
}

const accountsOnlyFile = writeFixture(`
servers:
  main:
    url: https://screeps.com/
    accounts:
      alt:
        token: "alt-token"
`);

try {
  assert.throws(
    () => resolveServerConfig('main', undefined, accountsOnlyFile),
    /未配置默认账号 token.*--account/,
  );
  assert.equal(resolveServerConfig('main', 'alt', accountsOnlyFile).server.token, 'alt-token');
} finally {
  fs.unlinkSync(accountsOnlyFile);
}

// 服务器块可覆盖内置目标的分片、默认分片和代码分支；新赛季换分片不用改代码。
const overrideFile = writeFixture(`
servers:
  season:
    url: https://screeps.com/season/
    token: "season-token"
    shards: [shardSeason, shardNext]
    defaultShard: shardNext
    codeBranch: s12
  main:
    url: https://screeps.com/
    token: "main-token"
    codeBranch: experiment
  staging:
    url: http://127.0.0.1:21025/
    token: "staging-token"
    defaultShard: shardA
`);

try {
  const season = resolveTarget({target: 'season'}, overrideFile);
  assert.equal(season.shard, 'shardNext');
  assert.equal(season.config.codeBranch, 's12');
  assert.equal(resolveTarget({target: 'season', shard: 'shardSeason'}, overrideFile).shard, 'shardSeason');
  assert.throws(() => resolveTarget({target: 'season', shard: 'shard2'}, overrideFile), /不支持分片 shard2/);

  // 只覆盖一项时，其余沿用内置默认值。
  const main = resolveTarget({target: 'main'}, overrideFile);
  assert.equal(main.config.codeBranch, 'experiment');
  assert.deepEqual(main.config.shards, resolveTarget({target: 'main'}, NO_CONFIG).config.shards);
  assert.equal(main.shard, resolveTarget({target: 'main'}, NO_CONFIG).shard);

  // yml 里新增的服务器块直接可用；只给 defaultShard 时分片列表就是它。
  const staging = resolveTarget({target: 'staging'}, overrideFile);
  assert.equal(staging.shard, 'shardA');
  assert.deepEqual(staging.config.shards, ['shardA']);
  assert.equal(resolveServerConfig('staging', undefined, overrideFile).server.token, 'staging-token');
  assert.throws(() => resolveTarget({target: 'nowhere'}, overrideFile), /不支持目标：nowhere。可选：.*staging/);
} finally {
  fs.unlinkSync(overrideFile);
}

const badOverrideFile = writeFixture(`
servers:
  season:
    url: https://screeps.com/season/
    token: "season-token"
    shards: [shardSeason]
    defaultShard: shardOther
  main:
    url: https://screeps.com/
    token: "main-token"
    shards: shard2
`);

try {
  assert.throws(() => resolveTarget({target: 'season'}, badOverrideFile), /defaultShard "shardOther" 不在分片列表里/);
  assert.throws(() => resolveTarget({target: 'main'}, badOverrideFile), /shards 必须是非空的分片名数组/);
} finally {
  fs.unlinkSync(badOverrideFile);
}

// resolveShards：单分片、逗号多分片去重、all / allShards 及非法分片校验。
assert.deepEqual(resolveShards({target: 'main', shard: 'shard2,shardX,shard2'}, NO_CONFIG).shards, ['shard2', 'shardX']);
assert.deepEqual(resolveShards({target: 'main', shard: 'all'}, NO_CONFIG).shards, ['shard0', 'shard1', 'shard2', 'shard3', 'shardX']);
assert.deepEqual(resolveShards({target: 'ptr', allShards: true}, NO_CONFIG).shards, ['shard0', 'shard1', 'shard2', 'shard3']);
assert.throws(() => resolveShards({target: 'season', shard: 'shardSeason,shard2'}, NO_CONFIG), /不支持分片 shard2/);

// 加深设施摘要：storageStore/terminalStore/labDetails/factoryDetails/nuker/spawningDetails/safeMode。
const facilityRoom = objectSummary([
  {type: 'controller', level: 8, x: 10, y: 10, user: 'me', safeMode: 12000, safeModeAvailable: 2},
  {type: 'spawn', name: 'S1', user: 'me', spawning: {name: 'c1', needTime: 60, spawnTime: 10025}},
  {type: 'storage', user: 'me', store: {energy: 100000, XGH2O: 5000, H: 0}},
  {type: 'terminal', user: 'me', store: {energy: 30000, ops: 1200}},
  {type: 'lab', _id: 'l1', x: 12, y: 13, user: 'me', store: {energy: 2000, XGH2O: 3000}, cooldownTime: 10005},
  {type: 'factory', _id: 'f1', user: 'me', level: 2, cooldownTime: 10010, store: {battery: 400}},
  {type: 'nuker', user: 'me', store: {energy: 300000, G: 5000}, cooldownTime: 10500},
], 'me', {gameTime: 10000});
assert.deepEqual(facilityRoom.storageStore, {energy: 100000, XGH2O: 5000});
assert.deepEqual(facilityRoom.terminalStore, {energy: 30000, ops: 1200});
assert.equal(facilityRoom.spawningDetails[0].remainingTime, 25);
assert.equal(facilityRoom.labDetails[0].mineralType, 'XGH2O');
assert.equal(facilityRoom.labDetails[0].cooldown, 5);
assert.equal(facilityRoom.factoryDetails.level, 2);
assert.equal(facilityRoom.factoryDetails.cooldown, 10);
assert.equal(facilityRoom.nuker.G, 5000);
assert.equal(facilityRoom.controller.safeMode, 2000);

// season 目标官服 room-history 应走根路径 /room-history/shardSeason/...，不影响 main/ptr/pserver。
(async () => {
  const seasonReqCalls = [];
  const originalSeasonHistory = async () => ({unexpected: true});
  const seasonApi = {
    isSeasonServer: true,
    isOfficialServer: true,
    server: {url: 'https://screeps.com/season/'},
    history: originalSeasonHistory,
    req: async (method, url) => {
      seasonReqCalls.push({method, url});
      return {ok: 1, base: 392200, ticks: {}};
    },
  };
  patchSeasonHistory(seasonApi);
  assert.notEqual(seasonApi.history, originalSeasonHistory);
  await seasonApi.history('W19N28', 392200, 'shardSeason');
  await seasonApi.history('E1N1', 100);
  assert.deepEqual(seasonReqCalls, [
    {method: 'GET', url: 'https://screeps.com/room-history/shardSeason/W19N28/392200.json'},
    {method: 'GET', url: 'https://screeps.com/room-history/shardSeason/E1N1/100.json'},
  ]);

  // 边界：当官方 season 客户端的 api.server.url 缺省时，仍应显式回落到 https://screeps.com 而不抛 TypeError。
  const fallbackReqCalls = [];
  const noUrlSeasonApi = {
    isSeasonServer: true,
    isOfficialServer: true,
    server: {},
    history: originalSeasonHistory,
    req: async (method, url) => {
      fallbackReqCalls.push({method, url});
      return {ok: 1, base: 392200, ticks: {}};
    },
  };
  patchSeasonHistory(noUrlSeasonApi);
  await noUrlSeasonApi.history('W19N28', 392200, 'shardSeason');
  assert.deepEqual(fallbackReqCalls, [
    {method: 'GET', url: 'https://screeps.com/room-history/shardSeason/W19N28/392200.json'},
  ]);

  for (const untouched of [
    {isSeasonServer: false, isOfficialServer: true, server: {url: 'https://screeps.com/'}, history: originalSeasonHistory},
    {isSeasonServer: false, isOfficialServer: true, server: {url: 'https://screeps.com/ptr/'}, history: originalSeasonHistory},
    {isSeasonServer: false, isOfficialServer: false, server: {url: 'http://127.0.0.1:21025/'}, history: originalSeasonHistory},
  ]) {
    patchSeasonHistory(untouched);
    assert.equal(untouched.history, originalSeasonHistory);
  }

  // worktree .screeps.yml 查找：显式传 file 严格按入参不回退；本地存在优先本地；worktree 缺失时回退主仓库根目录。
  {
    let gitCalled = 0;
    const mockGit = () => {
      gitCalled += 1;
      return '/repo/main/.git\n';
    };

    // 显式传参：即使不存在也绝不回退或调 git
    assert.equal(resolveConfigFile('/explicit/missing.yml', {
      repoRoot: '/repo/worktree',
      existsSync: p => p === '/repo/main/.screeps.yml',
      execFileSync: mockGit,
    }), '/explicit/missing.yml');
    assert.equal(gitCalled, 0);

    // 本地存在：直接返回本地文件，不调 git
    assert.equal(resolveConfigFile(undefined, {
      repoRoot: '/repo/worktree',
      existsSync: p => p === '/repo/worktree/.screeps.yml' || p === '/repo/main/.screeps.yml',
      execFileSync: mockGit,
    }), '/repo/worktree/.screeps.yml');
    assert.equal(gitCalled, 0);

    // worktree 本地缺失、主仓库存在：经 --git-common-dir 回退到主仓库根目录 .screeps.yml
    assert.equal(resolveConfigFile(undefined, {
      repoRoot: '/repo/worktree',
      existsSync: p => p === '/repo/main/.screeps.yml',
      execFileSync: mockGit,
    }), '/repo/main/.screeps.yml');
    assert.equal(gitCalled, 1);

    // 非 git 目录（git 抛错）或主仓库也缺失：回落到本地路径不抛异常
    assert.equal(resolveConfigFile(undefined, {
      repoRoot: '/repo/worktree',
      existsSync: () => false,
      execFileSync: () => { throw new Error('not a git repo'); },
    }), '/repo/worktree/.screeps.yml');
    assert.equal(resolveConfigFile(undefined, {
      repoRoot: '/repo/worktree',
      existsSync: () => false,
      execFileSync: mockGit,
    }), '/repo/worktree/.screeps.yml');
  }

  // extractUserRooms / extractShardInfo 单一真源：多分片严禁串扰，单分片/私服准确回退，空结构优雅降级。
  {
    const pserverRoomsPayload = {
      ok: 1,
      rooms: ['W3N6', 'W2N4', 'W5N7', 'W7N8', 'W5N3'],
      shards: {privSrv: ['W3N6', 'W2N4', 'W5N7', 'W7N8', 'W5N3']},
    };
    const pserverShardsPayload = {
      ok: 1,
      shards: [{cpuLimit: 0, lastTicks: [1500, 1550], name: null, rooms: 441, tick: 1524.4333}],
    };

    // 1) 多分片反例（singleShard = false）：shardX 未命中时严禁串入其他分片或顶层 rooms
    assert.deepEqual(extractUserRooms({shards: {shard2: ['W1N1']}}, 'shardX', {singleShard: false}), []);
    assert.deepEqual(extractUserRooms({rooms: ['W1N1'], shards: {shard2: ['W1N1']}}, 'shardX', {singleShard: false}), []);
    assert.deepEqual(extractUserRooms({rooms: ['W1N1']}, 'shardX'), []);
    assert.equal(extractShardInfo(pserverShardsPayload, 'shardX', {singleShard: false}), null);
    assert.equal(extractShardInfo({shards: [{name: 'shard2', tick: 3000}]}, 'shardX', {singleShard: false}), null);

    // 2) 私服单分片正例（singleShard = true）：精确命中优先，未命中回退顶层 rooms 或唯一 shards 键
    assert.deepEqual(extractUserRooms(pserverRoomsPayload, 'shard0', {singleShard: true}), ['W3N6', 'W2N4', 'W5N7', 'W7N8', 'W5N3']);
    assert.deepEqual(extractUserRooms({ok: 1, shards: {privSrv: ['W3N6']}}, 'shard0', {singleShard: true}), ['W3N6']);
    assert.deepEqual(extractUserRooms({ok: 1, rooms: ['W9N9'], shards: {shard0: ['W1N1']}}, 'shard0', {singleShard: true}), ['W1N1']);
    assert.equal(extractShardInfo(pserverShardsPayload, 'shard0', {singleShard: true}).tick, 1524.4333);
    assert.equal(extractShardInfo({ok: 1, shards: [{name: 'privSrv', tick: 1600}]}, 'shard0', {singleShard: true}).tick, 1600);
    // 单分片下如果 shards 含多个不匹配键，不盲目猜房间或分片
    assert.deepEqual(extractUserRooms({ok: 1, shards: {a: ['W1N1'], b: ['W2N2']}}, 'shard0', {singleShard: true}), []);
    assert.equal(extractShardInfo({ok: 1, shards: [{name: 'a', tick: 1000}, {name: 'b', tick: 2000}]}, 'shard0', {singleShard: true}), null);

    // 3) 空数据与异常结构边界反例
    for (const emptyPayload of [null, undefined, {ok: 1}, {ok: 1, rooms: [], shards: {}}, {ok: 1, shards: null}]) {
      assert.deepEqual(extractUserRooms(emptyPayload, 'shard0', {singleShard: true}), []);
      assert.equal(extractShardInfo(emptyPayload, 'shard0', {singleShard: true}), null);
    }
    assert.equal(extractShardInfo({ok: 1, shards: []}, 'shard0', {singleShard: true}), null);

    // 4) readSummary 集成：pserver 单分片能读出房间与 shardInfo；main 多分片不串扰
    const origContext = clientModule.context;
    try {
      clientModule.context = async () => ({
        target: 'pserver',
        config: {server: 'pserver', app: 'pserver', shards: ['shard0'], defaultShard: 'shard0', codeBranch: 'default'},
        shard: 'shard0',
        account: {_id: 'u-priv', username: 'PrivateBot', cpu: 100, gcl: 1000000},
        api: {
          gameTime: async () => ({ok: 1, time: 12345}),
          userRooms: async () => pserverRoomsPayload,
          gameShardsInfo: async () => pserverShardsPayload,
          userCodeGet: async () => ({modules: {main: 'x'}}),
        },
      });
      const pSummary = await readSummary({target: 'pserver'});
      assert.deepEqual(pSummary.rooms, ['W3N6', 'W2N4', 'W5N7', 'W7N8', 'W5N3']);
      assert.equal(pSummary.shardInfo.tick, 1524.4333);

      clientModule.context = async () => ({
        target: 'main',
        config: {server: 'main', app: 'default', shards: ['shard0', 'shard1', 'shard2', 'shard3', 'shardX'], defaultShard: 'shard2', codeBranch: 'main'},
        shard: 'shardX',
        account: {_id: 'u-main', username: 'MainBot', cpu: 100, gcl: 1000000},
        api: {
          gameTime: async () => ({ok: 1, time: 99999}),
          userRooms: async () => ({ok: 1, rooms: ['W1N1'], shards: {shard2: ['W1N1']}}),
          gameShardsInfo: async () => ({ok: 1, shards: [{name: 'shard2', tick: 3200}]}),
          userCodeGet: async () => ({modules: {main: 'x'}}),
        },
      });
      const mSummary = await readSummary({target: 'main', shard: 'shardX'});
      assert.deepEqual(mSummary.rooms, []);
      assert.equal(mSummary.shardInfo, null);
    } finally {
      clientModule.context = origContext;
    }
  }

  // sanitizeUrl：剥离 URL userinfo 中的明文凭据，不破坏普通 URL。
  {
    assert.equal(sanitizeUrl('http://alice:supersecret@192.168.1.10:21025/api'), 'http://192.168.1.10:21025/api');
    assert.equal(sanitizeUrl('https://tokenOnly@screeps.com/'), 'https://screeps.com/');
    assert.equal(sanitizeUrl('http://192.168.1.10:21025/'), 'http://192.168.1.10:21025/');
    assert.equal(sanitizeUrl(null), null);
  }

  console.log('客户端基础测试通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
