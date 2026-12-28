'use strict';

const ROOM_RE = /^([WE])(\d+)([NS])(\d+)$/;

/** 把 E5S5 形式的房间名解析为整数坐标，W/N 方向为负。 */
function parseRoomName(name) {
  const match = String(name).match(ROOM_RE);
  if (!match) throw new Error(`房间名格式无效：${name}`);
  const x = match[1] === 'W' ? -Number(match[2]) - 1 : Number(match[2]);
  const y = match[3] === 'N' ? -Number(match[4]) - 1 : Number(match[4]);
  return {name, x, y};
}

/** 把整数坐标还原为房间名，坐标必须来自 parseRoomName 的同一套约定。 */
function formatRoomName(x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error('房间坐标必须是整数');
  return `${x < 0 ? `W${-x - 1}` : `E${x}`}${y < 0 ? `N${-y - 1}` : `S${y}`}`;
}

/** 返回以 name 为中心、radius 为半径的方形范围内全部房间名（含中心）。 */
function getNeighborRooms(name, radius = 1) {
  const center = parseRoomName(name);
  if (!Number.isInteger(radius) || radius < 0) throw new Error('范围必须是非负整数');
  const result = [];
  for (let y = center.y - radius; y <= center.y + radius; y++) {
    for (let x = center.x - radius; x <= center.x + radius; x++) result.push(formatRoomName(x, y));
  }
  return result;
}

/** 兼容两种地形返回格式：非编码的格子数组，或官方编码的 2500 字符地形串。 */
function terrainCells(terrain) {
  if (!terrain) return [];
  let cells = terrain;
  if (Array.isArray(terrain) && terrain.length === 1 && typeof terrain[0]?.terrain === 'string') cells = terrain[0];
  const encoded = Array.isArray(cells) ? cells[0] || cells['0'] : cells;
  if (Array.isArray(cells) && cells.every(cell => cell && typeof cell.type === 'string')) return cells;
  if (!encoded || typeof encoded.terrain !== 'string') return [];
  const result = [];
  for (let i = 0; i < encoded.terrain.length; i++) {
    const value = Number(encoded.terrain[i]);
    if (value === 0) continue;
    result.push({x: i % 50, y: Math.floor(i / 50), type: value === 1 ? 'wall' : value === 2 ? 'swamp' : `unknown:${value}`});
  }
  return result;
}

/** 统计一个房间的墙、沼泽、平地格子数。 */
function terrainSummary(terrain) {
  const cells = terrainCells(terrain);
  const result = {wall: 0, swamp: 0, plain: 2500 - cells.length, unknown: 0, total: 2500};
  for (const cell of cells) {
    if (cell.type === 'wall') result.wall++;
    else if (cell.type === 'swamp') result.swamp++;
    else result.unknown++;
  }
  result.plain = Math.max(0, result.plain);
  return result;
}

/** 把地形渲染为 50 行 ASCII 图：# 墙、~ 沼泽、. 平地。 */
function terrainAscii(terrain) {
  const grid = Array.from({length: 50}, () => Array(50).fill('.'));
  for (const cell of terrainCells(terrain)) grid[cell.y][cell.x] = cell.type === 'wall' ? '#' : cell.type === 'swamp' ? '~' : '?';
  return grid.map(row => row.join('')).join('\n');
}

const ROOM_ASCII_LEGEND = 'S=Spawn T=Tower R=Rampart W=Wall C=Controller B=Storage X=Terminal L=Lab F=Factory e=Extension ,=Road $=Source M=Mineral O=Portal +=Site n=TerminalNode r=TerminalNode废墟 %=PowerBank d=Deposit c=己方Creep E=敌方Creep P=PowerCreep';

const OBJECT_SYMBOL_PRIORITY = {
  road: [1, ','],
  container: [2, 'u'],
  constructedWall: [3, 'W'],
  rampart: [4, 'R'],
  source: [5, '$'],
  mineral: [5, 'M'],
  portal: [5, 'O'],
  powerBank: [5, '%'],
  deposit: [5, 'd'],
  controller: [6, 'C'],
  storage: [6, 'B'],
  terminal: [6, 'X'],
  terminalNode: [6, 'n'],
  lab: [6, 'L'],
  factory: [6, 'F'],
  extension: [6, 'e'],
  link: [6, 'k'],
  observer: [6, 'b'],
  nuker: [6, 'N'],
  powerSpawn: [6, 'p'],
  extractor: [6, 'x'],
  tower: [7, 'T'],
  spawn: [8, 'S'],
  constructionSite: [9, '+'],
};

function isTerminalNodeRuin(object) {
  return object?.type === 'ruin' && (object.structure?.type === 'terminalNode' || object.structure?.structureType === 'terminalNode');
}

function normalizeTerminalNode(item) {
  if (!item) return null;
  if (isTerminalNodeRuin(item)) {
    return {
      state: 'ruin',
      x: item.x,
      y: item.y,
      hits: item.structure?.hits ?? 0,
      hitsMax: item.structure?.hitsMax ?? 0,
      active: false,
      destroyTime: item.destroyTime ?? null,
      decayTime: item.decayTime ?? null,
    };
  }
  const active = Boolean(item.active);
  return {
    state: active ? 'active' : 'recharging',
    x: item.x,
    y: item.y,
    hits: item.hits ?? 0,
    hitsMax: item.hitsMax ?? 0,
    active,
  };
}

/** 把地形与房间对象叠加渲染为 50x50 ASCII 战局图。 */
function roomAscii(terrain, objects = [], userId) {
  const grid = Array.from({length: 50}, () => Array(50).fill('.'));
  const prio = Array.from({length: 50}, () => Array(50).fill(0));
  for (const cell of terrainCells(terrain)) {
    grid[cell.y][cell.x] = cell.type === 'wall' ? '#' : cell.type === 'swamp' ? '~' : '?';
  }
  const paint = (x, y, p, ch) => {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 49 || y < 0 || y > 49) return;
    if (p >= prio[y][x]) {
      prio[y][x] = p;
      grid[y][x] = ch;
    }
  };
  for (const item of objects) {
    if (!item) continue;
    if (item.type === 'creep') {
      const own = userId !== undefined && item.user === userId;
      paint(item.x, item.y, own ? 10 : 11, own ? 'c' : 'E');
      continue;
    }
    if (item.type === 'powerCreep') {
      paint(item.x, item.y, 12, 'P');
      continue;
    }
    if (isTerminalNodeRuin(item)) {
      paint(item.x, item.y, 2, 'r');
      continue;
    }
    const spec = OBJECT_SYMBOL_PRIORITY[item.type];
    if (spec) paint(item.x, item.y, spec[0], spec[1]);
  }
  return grid.map(row => row.join('')).join('\n');
}

/** 从 version() 返回值提取服务器能力：是否赛季服、自定义对象、赛季资源类型、是否有反应堆。 */
function featureMap(version = {}) {
  // 赛季服的 features 在 serverData.features，旧版服务器在顶层 features
  const features = version.features || version.serverData?.features || [];
  const names = new Set(features.map(feature => feature && feature.name).filter(Boolean));
  const custom = version.serverData?.customObjectTypes || {};
  const resources = {};
  for (const feature of features) {
    for (const [type, name] of Object.entries(feature?.resourceTypeNames || {})) resources[type] = name;
  }
  const seasonFeatures = [...names].filter(name => name.startsWith('season'));
  return {
    season: names.has('season-world') || seasonFeatures.length > 0 || Boolean(version.serverData?.season),
    seasonFeatures,
    customObjectTypes: Object.keys(custom),
    resourceTypeNames: resources,
    hasReactor: Boolean(custom.reactor),
    hasSeasonResource: Object.keys(resources).length > 0,
  };
}

/** 按服务器能力把房间对象分类；矿物类型命中赛季资源表时计入 seasonResources。 */
function classifyObjects(objects = [], capabilities = {}) {
  const result = {
    controller: [],
    sources: [],
    minerals: [],
    seasonResources: [],
    reactors: [],
    terminalNodes: [],
    powerBanks: [],
    deposits: [],
    keeperLairs: [],
    invaderCores: [],
    other: [],
  };
  const resourceTypes = new Set(Object.keys(capabilities.resourceTypeNames || {}));
  for (const object of objects) {
    if (!object) continue;
    if (object.type === 'controller') result.controller.push(object);
    else if (object.type === 'source') result.sources.push(object);
    else if (object.type === 'mineral') {
      result.minerals.push(object);
      if (resourceTypes.has(object.mineralType)) result.seasonResources.push(object);
    } else if (object.type === 'reactor' || object.structureType === 'reactor') result.reactors.push(object);
    else if (object.type === 'terminalNode' || isTerminalNodeRuin(object)) result.terminalNodes.push(object);
    else if (object.type === 'powerBank') result.powerBanks.push(object);
    else if (object.type === 'deposit') result.deposits.push(object);
    else if (object.type === 'keeperLair') result.keeperLairs.push(object);
    else if (object.type === 'invaderCore') result.invaderCores.push(object);
    else result.other.push(object);
  }
  return result;
}

/** 汇总单个房间的状态、地形、资源和反应堆，用于选点比较。 */
function summarizeRoom({room, status, terrain, objects, version}) {
  const capabilities = featureMap(version);
  const classified = classifyObjects(objects, capabilities);
  const seasonResourceAmount = classified.seasonResources.reduce((sum, item) => sum + (item.mineralAmount || 0), 0);
  const terminalNodeRaw = classified.terminalNodes.find(item => item.type === 'terminalNode') || classified.terminalNodes[0] || null;
  return {
    room,
    status: status?.room?.status || status?.status || null,
    terrain: terrainSummary(terrain),
    terrainCells: terrainCells(terrain),
    controller: classified.controller[0] || null,
    sources: classified.sources.length,
    minerals: classified.minerals.map(item => ({type: item.mineralType, amount: item.mineralAmount || 0, x: item.x, y: item.y})),
    seasonResources: classified.seasonResources.map(item => ({type: item.mineralType, amount: item.mineralAmount || 0, x: item.x, y: item.y})),
    seasonResourceAmount,
    reactors: classified.reactors.map(item => ({x: item.x, y: item.y, owner: item.user || item.owner || null, store: item.store || {}, launchTime: item.launchTime || null})),
    terminalNode: normalizeTerminalNode(terminalNodeRaw),
    powerBanks: classified.powerBanks.map(item => ({
      x: item.x,
      y: item.y,
      power: item.power ?? 0,
      hits: item.hits ?? 0,
      hitsMax: item.hitsMax ?? 0,
      decayTime: item.decayTime ?? null,
    })),
    deposits: classified.deposits.map(item => {
      const harvested = item.harvested ?? 0;
      return {
        x: item.x,
        y: item.y,
        depositType: item.depositType || null,
        harvested,
        lastCooldown: item.lastCooldown ?? (harvested > 0 ? Math.ceil(0.001 * Math.pow(harvested, 1.2)) : 0),
        cooldownTime: item.cooldownTime ?? null,
        decayTime: item.decayTime ?? null,
      };
    }),
    keeperLairs: classified.keeperLairs.length,
    invaderCores: classified.invaderCores.length,
    capabilities,
  };
}

/** 聚合一批房间的扫描结果，给出范围级的总数统计。results 元素为 {ok, value|error}。 */
function summarizeResults(results) {
  const successful = results.filter(item => item.ok).map(item => item.value);
  const terminalNodes = {active: 0, recharging: 0, ruin: 0};
  for (const room of successful) {
    const state = room.terminalNode?.state;
    if (state && Object.hasOwn(terminalNodes, state)) terminalNodes[state] += 1;
  }
  return {
    rooms: successful.length,
    failed: results.length - successful.length,
    controllers: successful.filter(room => room.controller).length,
    reactors: successful.reduce((sum, room) => sum + room.reactors.length, 0),
    terminalNodes,
    seasonResourceAmount: successful.reduce((sum, room) => sum + room.seasonResourceAmount, 0),
    terrain: successful.reduce((sum, room) => ({wall: sum.wall + room.terrain.wall, swamp: sum.swamp + room.terrain.swamp, plain: sum.plain + room.terrain.plain}), {wall: 0, swamp: 0, plain: 0}),
  };
}

/** 对已扫描房间按开矿/扩张价值打分排序（双 Source、平原占比、矿物、控制器与状态）。 */
function rankRooms(results = []) {
  const successful = results.filter(item => item && item.ok && item.value).map(item => item.value);
  return successful.map(room => {
    const t = room.terrain || {plain: 0, swamp: 0, wall: 0};
    const plainRatio = t.plain / 2500;
    const swampRatio = t.swamp / 2500;
    const mineral = room.mineral ?? room.minerals?.[0]?.type ?? null;
    let score = 0;
    if (room.sources >= 2) score += 40;
    else if (room.sources === 1) score += 15;
    if (room.controller) score += 20;
    if (room.status === 'normal') score += 10;
    score += Math.round(plainRatio * 30);
    score -= Math.round(swampRatio * 20);
    if (mineral === 'X') score += 10;
    else if (mineral) score += 5;
    if (room.reactors?.length) score += 10;
    return {
      room: room.room,
      score,
      sources: room.sources,
      mineral,
      controller: room.controller,
      status: room.status,
      plainPct: Math.round(plainRatio * 1000) / 10,
      swampPct: Math.round(swampRatio * 1000) / 10,
      wallPct: Math.round((t.wall / 2500) * 1000) / 10,
      reactors: room.reactors?.length || 0,
    };
  }).sort((a, b) => b.score - a.score || b.plainPct - a.plainPct);
}

module.exports = {ROOM_ASCII_LEGEND, classifyObjects, featureMap, formatRoomName, getNeighborRooms, parseRoomName, rankRooms, roomAscii, summarizeResults, summarizeRoom, terrainAscii, terrainCells, terrainSummary};
