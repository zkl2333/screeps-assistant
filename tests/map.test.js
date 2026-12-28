'use strict';

const assert = require('node:assert/strict');
const {
  classifyObjects,
  featureMap,
  formatRoomName,
  getNeighborRooms,
  parseRoomName,
  rankRooms,
  roomAscii,
  summarizeResults,
  summarizeRoom,
  terrainAscii,
  terrainSummary,
} = require('../src/map/analysis');
const {objectSummary} = require('../src/api/client');
const {collectRooms, mapLimit, parseCacheTtl, parseConcurrency, readTerrainCache, writeTerrainCache} = require('../src/map/query');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 房间名与坐标互转
assert.deepEqual(parseRoomName('W3N2'), {name: 'W3N2', x: -4, y: -3});
assert.equal(formatRoomName(-3, -2), 'W2N1');
assert.equal(formatRoomName(0, 0), 'E0S0');
assert.deepEqual(getNeighborRooms('E0S0', 1), [
  'W0N0', 'E0N0', 'E1N0',
  'W0S0', 'E0S0', 'E1S0',
  'W0S1', 'E0S1', 'E1S1',
]);
assert.throws(() => parseRoomName('bad'), /房间名格式无效/);
assert.throws(() => getNeighborRooms('E0S0', -1), /非负整数/);

// 地形统计：非编码格子数组
const cellsTerrain = [
  {room: 'E0S0', x: 0, y: 0, type: 'wall'},
  {room: 'E0S0', x: 1, y: 0, type: 'swamp'},
];
assert.deepEqual(terrainSummary(cellsTerrain), {wall: 1, swamp: 1, plain: 2498, unknown: 0, total: 2500});
assert.match(terrainAscii(cellsTerrain), /^#~\./);

// 地形统计：官方编码地形串
assert.deepEqual(terrainSummary([{room: 'E0S0', terrain: '120'}]), {wall: 1, swamp: 1, plain: 2498, unknown: 0, total: 2500});
assert.deepEqual(terrainSummary(undefined), {wall: 0, swamp: 0, plain: 2500, unknown: 0, total: 2500});

// 服务器能力识别与对象分类
const capabilities = featureMap({features: [{name: 'season11', resourceTypeNames: {T: 'thorium'}}], serverData: {customObjectTypes: {reactor: {}}}});
assert.equal(capabilities.season, true);
assert.equal(capabilities.hasReactor, true);
assert.equal(capabilities.resourceTypeNames.T, 'thorium');
assert.equal(featureMap({}).season, false);

// 赛季服的 features 放在 serverData.features（当前线上实际格式）
const nested = featureMap({serverData: {features: [{name: 'season11', resourceTypeNames: {T: 'thorium'}}], customObjectTypes: {reactor: {}}}});
assert.equal(nested.season, true);
assert.equal(nested.resourceTypeNames.T, 'thorium');
assert.equal(nested.hasReactor, true);
const classified = classifyObjects([
  {type: 'mineral', mineralType: 'T', mineralAmount: 3000},
  {type: 'mineral', mineralType: 'H', mineralAmount: 1000},
  {type: 'reactor', x: 9, y: 24},
  {type: 'controller', level: 0},
], capabilities);
assert.equal(classified.seasonResources.length, 1);
assert.equal(classified.minerals.length, 2);
assert.equal(classified.reactors.length, 1);

// 单房间汇总
const room = summarizeRoom({
  room: 'E0S0',
  status: {room: {status: 'normal'}},
  terrain: cellsTerrain,
  objects: [
    {type: 'source', x: 5, y: 5},
    {type: 'mineral', mineralType: 'T', mineralAmount: 3000, x: 7, y: 7},
    {type: 'reactor', x: 9, y: 24, user: 'me', store: {T: 100}},
  ],
  version: {features: [{name: 'season11', resourceTypeNames: {T: 'thorium'}}], serverData: {customObjectTypes: {reactor: {}}}},
});
assert.equal(room.status, 'normal');
assert.equal(room.sources, 1);
assert.equal(room.seasonResourceAmount, 3000);
assert.deepEqual(room.reactors, [{x: 9, y: 24, owner: 'me', store: {T: 100}, launchTime: null}]);

const battleAscii = roomAscii([{x: 0, y: 0, type: 'wall'}], [
  {type: 'road', x: 1, y: 0},
  {type: 'rampart', x: 1, y: 0},
  {type: 'spawn', x: 2, y: 0, user: 'me'},
  {type: 'creep', x: 3, y: 0, user: 'me'},
  {type: 'creep', x: 4, y: 0, user: 'enemy'},
], 'me');
assert.equal(battleAscii.split('\n')[0].slice(0, 6), '#RScE.');

const ranked = rankRooms([
  {ok: true, value: {room: 'W1N1', sources: 1, controller: true, status: 'normal', mineral: 'H', terrain: {plain: 1000, swamp: 1000, wall: 500}, reactors: []}},
  {ok: true, value: {room: 'W2N2', sources: 2, controller: true, status: 'normal', mineral: 'X', terrain: {plain: 2000, swamp: 100, wall: 400}, reactors: []}},
  {ok: false, error: 'skip'},
]);
assert.equal(ranked.length, 2);
assert.equal(ranked[0].room, 'W2N2');
assert.equal(ranked[0].mineral, 'X');
assert.ok(ranked[0].score > ranked[1].score);

// 真实链路：summarizeRoom 输出（minerals 数组，无顶层 mineral）喂给 rankRooms，X 矿(+10) 与 H 矿(+5) 计分必须生效
const realXRoom = summarizeRoom({
  room: 'E1N1',
  status: {room: {status: 'normal'}},
  terrain: [],
  objects: [
    {type: 'controller', x: 10, y: 10, level: 0},
    {type: 'source', x: 5, y: 5},
    {type: 'source', x: 40, y: 40},
    {type: 'mineral', mineralType: 'X', mineralAmount: 50000, x: 20, y: 20},
  ],
  version: {},
});
const realHRoom = summarizeRoom({
  room: 'E2N1',
  status: {room: {status: 'normal'}},
  terrain: [],
  objects: [
    {type: 'controller', x: 10, y: 10, level: 0},
    {type: 'source', x: 5, y: 5},
    {type: 'source', x: 40, y: 40},
    {type: 'mineral', mineralType: 'H', mineralAmount: 50000, x: 20, y: 20},
  ],
  version: {},
});
const realNoMineralRoom = summarizeRoom({
  room: 'E3N1',
  status: {room: {status: 'normal'}},
  terrain: [],
  objects: [
    {type: 'controller', x: 10, y: 10, level: 0},
    {type: 'source', x: 5, y: 5},
    {type: 'source', x: 40, y: 40},
  ],
  version: {},
});
const realRanked = rankRooms([
  {ok: true, value: realNoMineralRoom},
  {ok: true, value: realHRoom},
  {ok: true, value: realXRoom},
]);
assert.equal(realRanked[0].room, 'E1N1');
assert.equal(realRanked[0].mineral, 'X');
assert.equal(realRanked[1].room, 'E2N1');
assert.equal(realRanked[1].mineral, 'H');
assert.equal(realRanked[2].room, 'E3N1');
assert.equal(realRanked[2].mineral, null);
assert.equal(realRanked[0].score - realRanked[2].score, 10);
assert.equal(realRanked[1].score - realRanked[2].score, 5);

// Season 12 能力识别（不硬编码 season11）与 terminalNode 四态 / powerBank / deposit
const s12Cap = featureMap({
  serverData: {
    features: [{name: 'season12', version: 1}, {name: 'season-world', version: 1}],
    customObjectTypes: {},
  },
});
assert.equal(s12Cap.season, true);
assert.deepEqual(s12Cap.seasonFeatures.sort(), ['season-world', 'season12']);
assert.equal(featureMap({features: [{name: 'season13', version: 1}]}).season, true);

const s12ActiveRoom = summarizeRoom({
  room: 'E10N10',
  status: {status: 'normal'},
  terrain: [],
  objects: [
    {type: 'terminalNode', x: 25, y: 25, hits: 2000000, hitsMax: 2000000, active: true},
    {type: 'powerBank', x: 10, y: 12, power: 4000, hits: 1500000, hitsMax: 2000000, decayTime: 589000},
    {type: 'deposit', x: 30, y: 31, depositType: 'metal', harvested: 1000, cooldownTime: 586000, decayTime: 600000},
  ],
  version: {serverData: {features: [{name: 'season12', version: 1}]}},
});
assert.deepEqual(s12ActiveRoom.terminalNode, {
  state: 'active', x: 25, y: 25, hits: 2000000, hitsMax: 2000000, active: true,
});
assert.deepEqual(s12ActiveRoom.powerBanks, [
  {x: 10, y: 12, power: 4000, hits: 1500000, hitsMax: 2000000, decayTime: 589000},
]);
assert.deepEqual(s12ActiveRoom.deposits, [
  {x: 30, y: 31, depositType: 'metal', harvested: 1000, lastCooldown: Math.ceil(0.001 * Math.pow(1000, 1.2)), cooldownTime: 586000, decayTime: 600000},
]);

const s12RechargingRoom = summarizeRoom({
  room: 'E11N10',
  status: {status: 'normal'},
  terrain: [],
  objects: [{type: 'terminalNode', x: 20, y: 20, hits: 82400, hitsMax: 2000000, active: false}],
  version: {serverData: {features: [{name: 'season12', version: 1}]}},
});
assert.deepEqual(s12RechargingRoom.terminalNode, {
  state: 'recharging', x: 20, y: 20, hits: 82400, hitsMax: 2000000, active: false,
});

const s12RuinRoom = summarizeRoom({
  room: 'E12N10',
  status: {status: 'normal'},
  terrain: [],
  objects: [
    {type: 'ruin', x: 15, y: 15, structure: {id: 'sp1', type: 'spawn', hits: 0, hitsMax: 5000}, destroyTime: 585700, decayTime: 586200, store: {energy: 100}},
    {type: 'ruin', x: 22, y: 22, structure: {id: 'tn1', type: 'terminalNode', hits: 0, hitsMax: 2000000}, destroyTime: 585801, decayTime: 586301, store: {}},
  ],
  version: {serverData: {features: [{name: 'season12', version: 1}]}},
});
assert.deepEqual(s12RuinRoom.terminalNode, {
  state: 'ruin', x: 22, y: 22, hits: 0, hitsMax: 2000000, active: false, destroyTime: 585801, decayTime: 586301,
});
assert.equal(realNoMineralRoom.terminalNode, null);

const s12Aggregated = summarizeResults([
  {ok: true, value: s12ActiveRoom},
  {ok: true, value: s12RechargingRoom},
  {ok: true, value: s12RuinRoom},
  {ok: true, value: realNoMineralRoom},
]);
assert.deepEqual(s12Aggregated.terminalNodes, {active: 1, recharging: 1, ruin: 1});

// ASCII 图例与 S12 / 过道符号（不覆盖 creep/spawn/tower）
const s12Ascii = roomAscii([], [
  {type: 'terminalNode', x: 0, y: 0, active: true},
  {type: 'powerBank', x: 1, y: 0},
  {type: 'deposit', x: 2, y: 0},
  {type: 'ruin', x: 3, y: 0, structure: {type: 'terminalNode'}},
  {type: 'ruin', x: 4, y: 0, structure: {type: 'terminalNode'}},
  {type: 'spawn', x: 4, y: 0, user: 'me'},
  {type: 'ruin', x: 5, y: 0, structure: {type: 'terminalNode'}},
  {type: 'tower', x: 5, y: 0, user: 'me'},
  {type: 'terminalNode', x: 6, y: 0, active: true},
  {type: 'creep', x: 6, y: 0, user: 'me'},
], 'me');
assert.equal(s12Ascii.split('\n')[0].slice(0, 7), 'n%drSTc');

// 逆向反例 1：gameTime 缺失或已超过 decayTime / nextRegenerationTime / cooldownTime，不得算出 NaN 或负数
const noTimeSummary = objectSummary([
  {type: 'ruin', x: 22, y: 22, structure: {id: 'tn1', type: 'terminalNode', hits: 0, hitsMax: 2000000}, decayTime: 586301, store: {}},
  {type: 'powerBank', x: 10, y: 12, power: 3000, hits: 500000, hitsMax: 2000000, decayTime: 589000},
  {type: 'deposit', x: 30, y: 31, depositType: 'biomass', harvested: 0, cooldownTime: 586000, decayTime: 600000},
  {type: 'mineral', mineralType: 'U', mineralAmount: 0, density: 3, nextRegenerationTime: 610000},
], 'me');
assert.equal(noTimeSummary.terminalNode.state, 'ruin');
assert.equal(noTimeSummary.terminalNode.ticksToDecay, undefined);
assert.equal(noTimeSummary.powerBanks[0].ticksToDecay, undefined);
assert.equal(noTimeSummary.deposits[0].cooldown, undefined);
assert.equal(noTimeSummary.deposits[0].ticksToDecay, undefined);
assert.equal(noTimeSummary.deposits[0].lastCooldown, 0);
assert.equal(noTimeSummary.mineral.density, 3);
assert.equal(noTimeSummary.mineral.ticksToRegeneration, undefined);
assert.equal(Number.isNaN(noTimeSummary.mineral.ticksToRegeneration), false);

const pastTimeSummary = objectSummary([
  {type: 'ruin', x: 22, y: 22, structure: {id: 'tn1', type: 'terminalNode', hits: 0, hitsMax: 2000000}, decayTime: 500, store: {}},
  {type: 'powerBank', x: 10, y: 12, power: 3000, hits: 500000, hitsMax: 2000000, decayTime: 900},
  {type: 'deposit', x: 30, y: 31, depositType: 'silicon', harvested: 100, cooldownTime: 800, decayTime: 700},
  {type: 'mineral', mineralType: 'K', mineralAmount: 0, density: 2, nextRegenerationTime: 600},
], 'me', {gameTime: 1000});
assert.equal(pastTimeSummary.terminalNode.ticksToDecay, 0);
assert.equal(pastTimeSummary.powerBanks[0].ticksToDecay, 0);
assert.equal(pastTimeSummary.deposits[0].cooldown, 0);
assert.equal(pastTimeSummary.deposits[0].ticksToDecay, 0);
assert.equal(pastTimeSummary.deposits[0].lastCooldown, Math.ceil(0.001 * Math.pow(100, 1.2)));
assert.equal(pastTimeSummary.mineral.ticksToRegeneration, 0);

// 逆向反例 2：普通 spawn 废墟与 terminalNode 废墟并存，不得误识别且资源汇总不漏算不崩溃
const spawnRuinOnly = objectSummary([
  {type: 'ruin', x: 5, y: 5, structure: {id: 's1', type: 'spawn', hits: 0, hitsMax: 5000}, decayTime: 1500, store: {energy: 250, H: 10}},
], 'me', {gameTime: 1000});
assert.equal(spawnRuinOnly.terminalNode, null);
assert.equal(spawnRuinOnly.ruins, 1);
assert.deepEqual(spawnRuinOnly.ruinStore, {energy: 250, H: 10});

const mixedRuinRoom = objectSummary([
  {type: 'ruin', x: 5, y: 5, structure: {id: 's1', type: 'spawn', hits: 0, hitsMax: 5000}, decayTime: 1500, store: {energy: 250}},
  {type: 'ruin', x: 22, y: 22, structure: {id: 'tn1', type: 'terminalNode', hits: 0, hitsMax: 2000000}, decayTime: 1400, store: {O: 50, energy: 0}},
  {type: 'ruin', x: 23, y: 23, structure: {id: 'ext1', type: 'extension'}},
], 'me', {gameTime: 1000});
assert.deepEqual(mixedRuinRoom.terminalNode, {
  state: 'ruin', x: 22, y: 22, hits: 0, hitsMax: 2000000, active: false, ticksToDecay: 400,
});
assert.equal(mixedRuinRoom.ruins, 3);
assert.deepEqual(mixedRuinRoom.ruinStore, {energy: 250, O: 50});

// 逆向反例 3：地面同时存在能量掉落与化合物掉落（type=energy 或 type=resource），不得错记成 energy: 0 或 NaN
const dropsAndDiagnostics = objectSummary([
  {type: 'energy', resourceType: 'energy', energy: 580},
  {type: 'energy', resourceType: 'XGH2O', XGH2O: 120},
  {type: 'resource', resourceType: 'U', amount: 50},
  {type: 'energy', resourceType: 'energy', energy: 20},
  {type: 'energy', resourceType: 'Z', Z: 0},
  {type: 'tombstone', store: {energy: 300, XGH2O: 15, H: 0}},
  {type: 'tombstone', store: {energy: 100}},
  {type: 'constructionSite', user: 'me', structureType: 'extension', progress: 1000, progressTotal: 3000},
  {type: 'constructionSite', user: 'me', structureType: 'extension', progress: 500, progressTotal: 3000},
  {type: 'constructionSite', user: 'me', structureType: 'rampart', progress: 2, progressTotal: 1},
  {type: 'constructionSite', user: 'enemy', structureType: 'tower', progress: 0, progressTotal: 5000},
  {type: 'container', store: {energy: 1000, H: 200}},
  {type: 'container', user: 'enemy', store: {energy: 500}},
  {type: 'link', user: 'me', store: {energy: 600}},
  {type: 'link', user: 'me', store: {energy: 200}},
  {type: 'link', user: 'enemy', store: {energy: 800}},
  {type: 'mineral', mineralType: 'O', mineralAmount: 10000, density: 4, nextRegenerationTime: 1500},
], 'me', {gameTime: 1000});
assert.deepEqual(dropsAndDiagnostics.droppedResources, {energy: 600, XGH2O: 120, U: 50});
assert.equal(dropsAndDiagnostics.tombstones, 2);
assert.deepEqual(dropsAndDiagnostics.tombstoneStore, {energy: 400, XGH2O: 15});
assert.equal(dropsAndDiagnostics.constructionSites, 3);
assert.equal(dropsAndDiagnostics.constructionRemainingEnergy, 4500);
assert.deepEqual(dropsAndDiagnostics.constructionSitesByType, {
  extension: {count: 2, progress: 1500, progressTotal: 6000, remaining: 4500},
  rampart: {count: 1, progress: 2, progressTotal: 1, remaining: 0},
});
assert.deepEqual(dropsAndDiagnostics.containers, {count: 2, totalEnergy: 1500, totalStore: 1700});
assert.deepEqual(dropsAndDiagnostics.links, {count: 2, totalEnergy: 800});
assert.deepEqual(dropsAndDiagnostics.mineral, {type: 'O', amount: 10000, density: 4, ticksToRegeneration: 500});

// 补充：objectSummary 实时态 terminalNode（active / recharging）与 mineral.ticksToRegeneration 回退
const liveTnActive = objectSummary([
  {type: 'terminalNode', x: 25, y: 25, hits: 2000000, hitsMax: 2000000, active: true},
  {type: 'mineral', mineralType: 'X', mineralAmount: 0, ticksToRegeneration: 1234},
], 'me', {gameTime: 1000});
assert.deepEqual(liveTnActive.terminalNode, {
  state: 'active', x: 25, y: 25, hits: 2000000, hitsMax: 2000000, active: true, ticksToDecay: undefined,
});
assert.deepEqual(liveTnActive.mineral, {type: 'X', amount: 0, ticksToRegeneration: 1234});

const liveTnRecharging = objectSummary([
  {type: 'terminalNode', x: 25, y: 25, hits: 82400, hitsMax: 2000000, active: false},
], 'me', {gameTime: 1000});
assert.deepEqual(liveTnRecharging.terminalNode, {
  state: 'recharging', x: 25, y: 25, hits: 82400, hitsMax: 2000000, active: false, ticksToDecay: undefined,
});

// 范围汇总：失败的房间只计入 failed
const aggregated = summarizeResults([
  {ok: true, value: room},
  {ok: false, room: 'E1S0', error: 'not found'},
]);
assert.equal(aggregated.rooms, 1);
assert.equal(aggregated.failed, 1);
assert.equal(aggregated.seasonResourceAmount, 3000);
assert.equal(aggregated.terrain.wall, 1);

// 扫描范围收集
assert.deepEqual(collectRooms({room: 'E5S5'}), ['E5S5']);
assert.deepEqual(collectRooms({rooms: 'E5S5, E6S5'}), ['E5S5', 'E6S5']);
assert.equal(collectRooms({around: 'E5S5', radius: 2}).length, 25);
const all = collectRooms({all: true, worldSize: {width: 10, height: 10}});
assert.equal(all.length, 100);
assert.ok(all.includes('E0S0') && all.includes('E4S4') && all.includes('W4N4') && !all.includes('E5S0'));
assert.throws(() => collectRooms({all: true}), /世界尺寸/);
assert.deepEqual(collectRooms({}), []);

assert.equal(parseConcurrency(undefined), 4);
assert.equal(parseConcurrency('8'), 8);
assert.throws(() => parseConcurrency(0), />= 1/);
assert.throws(() => parseConcurrency('foo'), />= 1/);
assert.equal(parseCacheTtl(undefined), null);
assert.equal(parseCacheTtl('60000'), 60000);
assert.throws(() => parseCacheTtl(0), />= 1/);
assert.throws(() => parseCacheTtl('bad'), />= 1/);

// 地形缓存：省略 TTL 时永不过期；给出 TTL 后按 mtime 失效
const cachePath = path.join(os.tmpdir(), `screeps-terrain-cache-${Date.now()}.json`);
writeTerrainCache(cachePath, [{room: 'E0S0', terrain: '1'}]);
assert.deepEqual(readTerrainCache(cachePath), [{room: 'E0S0', terrain: '1'}]);
assert.deepEqual(readTerrainCache(cachePath, 60_000), [{room: 'E0S0', terrain: '1'}]);
const staleTime = Date.now() - 120_000;
fs.utimesSync(cachePath, staleTime / 1000, staleTime / 1000);
assert.equal(readTerrainCache(cachePath, 60_000), null);
assert.deepEqual(readTerrainCache(cachePath), [{room: 'E0S0', terrain: '1'}]);
fs.unlinkSync(cachePath);

// 并发池：不超过并发上限，单个失败不影响整体；非法并发直接报错
async function testMapLimit() {
  let active = 0;
  let peak = 0;
  const results = await mapLimit([1, 2, 3, 4, 5], 2, async item => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    if (item === 3) throw new Error('boom');
    return item * 2;
  });
  assert.ok(peak <= 2, `并发峰值 ${peak} 应不超过 2`);
  assert.deepEqual(results[0], {ok: true, value: 2});
  assert.equal(results[2].ok, false);
  assert.equal(results[2].error, 'boom');
  assert.equal(results.filter(item => item.ok).length, 4);
  await assert.rejects(() => mapLimit([1], 0, async item => item), />= 1/);
  await assert.rejects(() => mapLimit([1], 'foo', async item => item), />= 1/);
}

testMapLimit()
  .then(() => console.log('地图分析测试通过'))
  .catch(error => { console.error(error); process.exitCode = 1; });
