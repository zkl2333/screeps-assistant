'use strict';

const assert = require('node:assert/strict');
const client = require('../src/api/client');
const queries = require('../src/api/queries');
const {HISTORY_CHUNK, chunkBase} = require('../src/api/replay');
const {applyOutputOptions} = require('../src/cli/output');

(async () => {
  // room-overview 的 endTime 以 interval 分钟为单位；最后一格还没结束。
  const interval = 8;
  const slot = Math.floor(Date.now() / (interval * 60_000));
  const overview = {
    owner: {username: 'tester'},
    stats: {
      energyHarvested: [{endTime: slot - 1, value: 100}, {endTime: slot, value: 40}, {endTime: slot + 1, value: 5}],
      creepsLost: [{endTime: slot - 1, value: 0}, {endTime: slot, value: 0}, {endTime: slot + 1, value: 0}],
    },
    totals: {energyHarvested: 145},
  };
  const overviewCalls = [];
  // 当前 tick 与分片平均 tick 时长（毫秒）；另一个分片的时长不同，用来确认按当前分片取。
  const gameTime = 77_950_310;
  const tickMs = 4000;
  const shardsInfo = {shards: [{name: 'shardY', tick: tickMs * 10}, {name: 'shardX', tick: tickMs}]};
  const gameTimeShards = [];
  const responses = {}; // 按 interval 换掉 gameRoomOverview 的回包，没设的用 overview
  const originalContext = client.context;
  const originalResolveTarget = client.resolveTarget;
  try {
    const mockContext = (apiOverrides = {}) => async options => ({
      target: options.target || 'main',
      shard: options.shard || 'shardX',
      account: {_id: 'u1', username: 'tester', cpu: 123, gcl: 1000, resources: {pixel: 4}},
      api: {
        userRooms: async () => ({shards: {shardX: ['E49N32']}}),
        gameRoomObjects: async () => ({objects: [
          {type: 'controller', level: 4, user: 'u1', x: 25, y: 25},
          {type: 'spawn', user: 'u1', x: 10, y: 10},
          {type: 'creep', user: '2', name: 'invader', x: 3, y: 3},
          {type: 'source', x: 5, y: 5},
        ], users: {u1: {username: 'tester'}, 2: {username: 'Invader'}}}),
        gameRoomOverview: async (room, interval) => {
          overviewCalls.push({room, interval});
          return responses[interval] ?? overview;
        },
        userMemoryGet: async () => ({data: '{"value":42}'}),
        userMemorySegmentGet: async id => ({[id]: 'segment'}),
        gameTime: async shard => {
          gameTimeShards.push(shard);
          return {ok: 1, time: gameTime};
        },
        gameShardsInfo: async () => shardsInfo,
        ...apiOverrides,
      },
    });
    client.context = mockContext();
    client.resolveTarget = options => ({target: options.target || 'main', shard: options.shard || 'shardX', config: {app: 'default', server: 'main'}});

    assert.deepEqual(await queries.listRooms({target: 'main', shard: 'shardX'}), {target: 'main', shard: 'shardX', rooms: ['E49N32']});
    assert.deepEqual((await queries.getRoom({target: 'main', shard: 'shardX', room: 'E49N32'})).summary.spawns, 1);
    assert.deepEqual(await queries.getMemory({target: 'main', shard: 'shardX', path: 'rooms.E49N32'}), {value: 42});
    assert.deepEqual(await queries.getSegment({target: 'main', shard: 'shardX', id: '0'}), {target: 'main', shard: 'shardX', segments: {'0': 'segment'}});
    assert.deepEqual(await queries.listShards({target: 'main', shard: 'shardX'}), shardsInfo);
    await assert.rejects(() => queries.getRoom({room: ''}), /需要 room/);

    // 省略路径读整个 Memory：传给官方接口的是空串；非 JSON 字符串原样返回。
    const memoryPaths = [];
    client.context = mockContext({userMemoryGet: async (memoryPath) => {
      memoryPaths.push(memoryPath);
      return {data: 'not json'};
    }});
    assert.equal(await queries.getMemory({}), 'not json');
    assert.deepEqual(memoryPaths, ['']);

    // 从 bin 收进来的查询：账号原样字段 + GCL 阶梯、代码模块（省略 branch 用配置分支）、市场挂单、消息。
    const codeBranches = [];
    client.context = async options => ({
      ...(await mockContext({
        userCodeGet: async branch => {
          codeBranches.push(branch);
          return {branch: branch || 'default', modules: {main: 'x', 'main.js.map': 'y'}};
        },
        gameMarketMyOrders: async shard => [{_id: 'o1', shard}],
        userMessagesUnreadCount: async () => ({count: 2}),
        userMessagesIndex: async () => ({messages: [{_id: 'm1'}]}),
      })(options)),
      config: {codeBranch: 'main'},
    });
    const accountResult = await queries.getAccount({});
    assert.equal(accountResult.username, 'tester');
    assert.equal(accountResult.cpu, 123);
    assert.deepEqual(accountResult.gclProgress, client.gclProgress(1000));
    assert.deepEqual(await queries.getCode({}), {branch: 'main', modules: ['main', 'main.js.map']});
    assert.deepEqual(await queries.getCode({branch: 'season'}), {branch: 'season', modules: ['main', 'main.js.map']});
    assert.deepEqual(codeBranches, ['main', 'season']);
    assert.deepEqual(await queries.getMarketOrders({shard: 'shardX'}), {shard: 'shardX', orders: [{_id: 'o1', shard: 'shardX'}]});
    assert.deepEqual(await queries.getMessages({}), {unread: {count: 2}, messages: {messages: [{_id: 'm1'}]}});

    // 读对话：用户名走索引自带的 users 表解析，直接给 id 也认；输出只留 date/type/text/unread。
    const threadCalls = [];
    const giacoId = '6a150bc8c953d4001377cc6e';
    const squisherId = '578c55f93fd9069e6b589717';
    const solaceId = '576db75fbe1cccb44b18c882';
    client.context = mockContext({
      userMessagesIndex: async () => ({
        messages: [{_id: giacoId}, {_id: squisherId}],
        users: {[giacoId]: {username: 'Giaco'}, [squisherId]: {username: 'squisher'}, [solaceId]: {username: 'Solace'}},
      }),
      userMessagesList: async respondent => {
        threadCalls.push(respondent);
        return {messages: [
          {_id: 'x', respondent, user: 'u1', date: '2026-11-09T02:09:12.952Z', type: 'in', text: 'hi', unread: false, outMessage: 'y'},
          {_id: 'y', respondent, user: 'u1', date: '2026-11-09T02:10:00.000Z', type: 'out', text: 'yo', unread: true},
        ]};
      },
    });
    assert.deepEqual(await queries.getMessageThread({respondent: 'giaco'}), {
      respondent: {id: giacoId, username: 'Giaco'},
      count: 2,
      messages: [
        {date: '2026-11-09T02:09:12.952Z', type: 'in', text: 'hi', unread: false},
        {date: '2026-11-09T02:10:00.000Z', type: 'out', text: 'yo', unread: true},
      ],
    });
    // 直接给 id：同样认，用户名从 users 表带上。
    assert.equal((await queries.getMessageThread({respondent: solaceId})).respondent.username, 'Solace');
    assert.deepEqual(threadCalls, [giacoId, solaceId]);
    // 缺参数和未知用户名都报错，且未知用户名会列出已有对话。
    await assert.rejects(() => queries.getMessageThread({}), /需要对方用户名或 id/);
    await assert.rejects(() => queries.getMessageThread({respondent: 'nobody'}), /找不到该用户名：nobody。已有对话：Giaco、squisher、Solace/);
    client.context = mockContext();

    // 全部对象原样返回；带 user 的补 username，无主对象不加字段。
    const objects = await queries.getRoomObjects({target: 'main', shard: 'shardX', room: 'E49N32'});
    assert.equal(objects.length, 4);
    assert.equal(objects.find(item => item.type === 'creep').username, 'Invader');
    assert.equal(objects.find(item => item.type === 'spawn').username, 'tester');
    assert.equal('username' in objects.find(item => item.type === 'source'), false);

    // 房间统计：总量按序列求和（官方 totals 漏掉的零值项也有），时间可解析回同一时刻，进行中的格子单独标出。
    const stats = await queries.getRoomStats({target: 'main', shard: 'shardX', room: 'E49N32', interval: String(interval)});
    assert.deepEqual(overviewCalls.at(-1), {room: 'E49N32', interval});
    assert.equal(stats.owner, 'tester');
    assert.equal(stats.stats.energyHarvested.total, 145);
    assert.equal(stats.stats.creepsLost.total, 0);
    const series = stats.stats.energyHarvested.series;
    assert.deepEqual(series.map(point => Date.parse(point.end)), [slot - 1, slot, slot + 1].map(index => index * interval * 60_000));
    assert.deepEqual(series.map(point => point.inProgress === true), [false, false, true]);

    const lost = await queries.getRoomStats({target: 'main', shard: 'shardX', room: 'E49N32', stat: 'creepsLost'});
    assert.deepEqual(Object.keys(lost.stats), ['creepsLost']);
    await assert.rejects(() => queries.getRoomStats({room: 'E49N32', stat: 'energyFoo'}), /未知统计项：energyFoo。可选：energyHarvested, creepsLost/);

    // 每格分钟数只有官方给的三档；不合法时联网前就报错。
    const callsBefore = overviewCalls.length;
    await assert.rejects(() => queries.getRoomStats({room: 'E49N32', interval: 60}), /interval 只支持/);
    assert.equal(overviewCalls.length, callsBefore);

    // 服务器没给统计（赛季服时有时无）：不报错，stats 为空；点名要某项时说明原因。
    assert.deepEqual(queries.formatRoomStats({ok: 1}, {interval}), {owner: null, interval, stats: {}});
    assert.throws(() => queries.formatRoomStats({ok: 1}, {interval, stat: 'creepsLost'}), /服务器没有返回该房间的统计数据/);

    // tick 换算：时钟是输入，结果可以手算。
    const clock = {gameTime, tickMs, at: 1_700_000_000_000};
    assert.equal(queries.estimateTick(clock, clock.at), gameTime);
    assert.equal(queries.estimateTick(clock, clock.at - 10 * tickMs), gameTime - 10);
    assert.equal(queries.estimateTick(clock, clock.at + 3 * tickMs), gameTime + 3);

    const slotMs = interval * 60_000;
    const perCell = slotMs / tickMs; // 一格多少 tick
    const elapsed = 105; // 当前格已经走过多少 tick
    const pure = {gameTime, tickMs, at: slot * slotMs + elapsed * tickMs};
    const withTicks = queries.formatRoomStats(overview, {interval, clock: pure, now: pure.at});
    const harvested = withTicks.stats.energyHarvested.series;
    assert.deepEqual(harvested.map(cell => cell.ticks), [
      [gameTime - elapsed - 2 * perCell, gameTime - elapsed - perCell - 1],
      [gameTime - elapsed - perCell, gameTime - elapsed - 1],
      [gameTime - elapsed, gameTime], // 进行中的格子到当前 tick 为止
    ]);
    for (let index = 1; index < harvested.length; index += 1) assert.equal(harvested[index - 1].ticks[1] + 1, harvested[index].ticks[0]);
    assert.deepEqual(Object.keys(withTicks), ['owner', 'interval', 'gameTime', 'tickMs', 'stats']);
    assert.deepEqual(Object.keys(harvested[0]), ['ticks', 'end', 'value']);
    assert.deepEqual(Object.keys(harvested[2]), ['ticks', 'end', 'value', 'inProgress']);
    assert.equal(withTicks.gameTime, gameTime);
    assert.equal(withTicks.tickMs, tickMs);
    assert.equal(queries.formatRoomStats(overview, {interval, clock: {...pure, tickMs: tickMs + 0.4}, now: pure.at}).tickMs, tickMs);

    // 没有 clock：除了没有 ticks / gameTime / tickMs，输出和以前完全一样。
    const bare = queries.formatRoomStats(overview, {interval, now: pure.at});
    assert.deepEqual(Object.keys(bare), ['owner', 'interval', 'stats']);
    assert.deepEqual(Object.keys(bare.stats.energyHarvested.series[2]), ['end', 'value', 'inProgress']);
    const stripped = structuredClone(withTicks.stats);
    for (const item of Object.values(stripped)) {
      for (const cell of item.series) delete cell.ticks;
    }
    assert.deepEqual(stripped, bare.stats);

    // 给 tick：每个 tick 恰好落在一格里，边界 tick 归各自那一格；total 只算留下的格子。
    const atTick = tick => queries.formatRoomStats(overview, {interval, clock: pure, now: pure.at, tick});
    for (const [tick, value] of [
      [gameTime - elapsed - perCell - 1, 100],
      [gameTime - elapsed - perCell, 40],
      [gameTime - elapsed - 1, 40],
      [gameTime - elapsed, 5],
      [gameTime, 5],
    ]) {
      const hit = atTick(tick);
      assert.equal(hit.tick, tick);
      assert.equal(hit.stats.energyHarvested.series.length, 1);
      assert.equal(hit.stats.energyHarvested.total, value);
      assert.equal(hit.stats.creepsLost.series.length, 1);
    }
    assert.deepEqual(Object.keys(atTick(gameTime)), ['owner', 'interval', 'gameTime', 'tickMs', 'tick', 'stats']);
    assert.deepEqual(atTick(gameTime - elapsed - 2 * perCell - 1).stats.energyHarvested, {total: 0, series: []});
    assert.throws(() => queries.formatRoomStats(overview, {interval, tick: gameTime}), /读不到当前 tick 或分片平均 tick 时长，无法按 tick 查询/);

    // getRoomStats：冻结 Date.now，格子边界和读时钟的时刻都固定，各档的 tick 范围可以手算。
    const frozenNow = Date.UTC(2026, 10, 5, 6, 0, 0) + elapsed * tickMs;
    const ticksPer = minutes => minutes * 60_000 / tickMs;
    const elapsedIn = minutes => (frozenNow % (minutes * 60_000)) / tickMs;
    // minutes 档里从当前格往前数 back 格（0 是进行中的当前格）的 tick 范围
    const span = (minutes, back) => {
      const from = gameTime - elapsedIn(minutes) - back * ticksPer(minutes);
      return [from, back === 0 ? gameTime : from + ticksPer(minutes) - 1];
    };
    const valueAt = (minutes, back) => minutes * (3 - back);
    // 每档三格（旧到新），值 = 档位 × 序号，从值就能看出回包来自哪一档哪一格。
    const overviewOf = minutes => {
      const current = Math.floor(frozenNow / (minutes * 60_000)) + 1; // 进行中那一格的 endTime
      const ends = [current - 2, current - 1, current];
      return {
        owner: {username: 'tester'},
        stats: {
          energyHarvested: ends.map((endTime, index) => ({endTime, value: minutes * (index + 1)})),
          creepsLost: ends.map(endTime => ({endTime, value: 0})),
        },
      };
    };
    const query = options => queries.getRoomStats({target: 'main', shard: 'shardX', room: 'E49N32', ...options});
    const calledSince = start => overviewCalls.slice(start).map(call => call.interval);
    const realNow = Date.now;
    Date.now = () => frozenNow;
    try {
      for (const minutes of [8, 180, 1440]) responses[minutes] = overviewOf(minutes);
      let mark = overviewCalls.length;

      // 不给 tick：每格带估算的 tick 范围，顶层带换算依据；按当前分片取 tick 时长，并把分片名传给 gameTime。
      const plain = await query({});
      assert.deepEqual(Object.keys(plain), ['target', 'shard', 'room', 'owner', 'interval', 'gameTime', 'tickMs', 'stats']);
      assert.equal(plain.gameTime, gameTime);
      assert.equal(plain.tickMs, tickMs);
      assert.deepEqual(plain.stats.energyHarvested.series.map(cell => cell.ticks), [span(8, 2), span(8, 1), span(8, 0)]);
      const other = await query({shard: 'shardY'});
      assert.equal(gameTimeShards.at(-1), 'shardY');
      assert.equal(other.tickMs, shardsInfo.shards[0].tick);

      // 给 tick：只剩覆盖它的那一格，total 等于它的值；数字和字符串都行，输出里的 tick 是数字。
      mark = overviewCalls.length;
      const inside = span(8, 1)[0] + 10;
      for (const given of [inside, String(inside)]) {
        const hit = await query({tick: given});
        assert.deepEqual(Object.keys(hit), ['target', 'shard', 'room', 'owner', 'interval', 'gameTime', 'tickMs', 'tick', 'stats']);
        assert.equal(hit.interval, 8);
        assert.equal(hit.tick, inside);
        assert.deepEqual(hit.stats.energyHarvested.series.map(cell => cell.ticks), [span(8, 1)]);
        assert.equal(hit.stats.energyHarvested.total, valueAt(8, 1));
        assert.equal(hit.stats.creepsLost.series.length, 1);
      }
      assert.deepEqual(calledSince(mark), [8, 8]);

      // 没指定 interval：8 档盖不到就升到 180，再不行升到 1440。
      const in180 = gameTime - 1000;
      const in1440 = gameTime - 20_000;
      assert.ok(in180 < span(8, 2)[0] && in1440 < span(180, 2)[0]); // 场景前提：更细的几档确实盖不到
      mark = overviewCalls.length;
      const second = await query({tick: in180});
      assert.equal(second.interval, 180);
      assert.deepEqual(calledSince(mark), [8, 180]);
      assert.deepEqual(second.stats.energyHarvested.series.map(cell => cell.ticks), [span(180, 1)]);
      assert.equal(second.stats.energyHarvested.total, valueAt(180, 1));
      mark = overviewCalls.length;
      const third = await query({tick: in1440});
      assert.equal(third.interval, 1440);
      assert.deepEqual(calledSince(mark), [8, 180, 1440]);
      assert.deepEqual(third.stats.energyHarvested.series.map(cell => cell.ticks), [span(1440, 1)]);
      const onlyLost = await query({tick: in180, stat: 'creepsLost'});
      assert.deepEqual(Object.keys(onlyLost.stats), ['creepsLost']);
      assert.equal(onlyLost.interval, 180);
      assert.equal(onlyLost.stats.creepsLost.series.length, 1);

      // 指定了 interval 就只查那一档；覆盖不到时写出这一档的范围并提示换更大的，最大一档没有更大的可换。
      mark = overviewCalls.length;
      assert.equal((await query({interval: 180, tick: in180})).interval, 180);
      assert.deepEqual(calledSince(mark), [180]);
      mark = overviewCalls.length;
      await assert.rejects(() => query({interval: 8, tick: in180}), error => {
        assert.match(error.message, /不在 interval 8 覆盖的范围内/);
        assert.ok(error.message.includes(`${span(8, 2)[0]}～${span(8, 0)[1]}`), error.message);
        assert.match(error.message, /更大的 --interval/);
        return true;
      });
      assert.deepEqual(calledSince(mark), [8]);
      const tooOld = span(1440, 2)[0] - 1;
      await assert.rejects(() => query({interval: 1440, tick: tooOld}), error => {
        assert.match(error.message, /不在 interval 1440 覆盖的范围内/);
        assert.doesNotMatch(error.message, /更大的/);
        return true;
      });

      // 三档都盖不到：报早于范围，并带上最大一档最早覆盖到的 tick。0 也是合法的 tick。
      mark = overviewCalls.length;
      await assert.rejects(() => query({tick: tooOld}), error => {
        assert.match(error.message, /^tick \d+ 早于官方房间统计能覆盖的范围/);
        assert.ok(error.message.includes(String(span(1440, 2)[0])), error.message);
        return true;
      });
      assert.deepEqual(calledSince(mark), [8, 180, 1440]);
      await assert.rejects(() => query({tick: 0}), /早于官方房间统计能覆盖的范围/);

      // 还没到的 tick 在查统计之前就报错；当前 tick 本身可以查。
      mark = overviewCalls.length;
      await assert.rejects(() => query({tick: gameTime + 1000}), error => error.message === `tick ${gameTime + 1000} 还没到（当前 tick ${gameTime}）`);
      assert.equal(overviewCalls.length, mark);
      assert.deepEqual((await query({tick: gameTime})).stats.energyHarvested.series.map(cell => cell.ticks), [span(8, 0)]);

      // tick 不是非负整数：联网前就报错，统计和时钟都没请求。
      mark = overviewCalls.length;
      const clockReads = gameTimeShards.length;
      for (const bad of ['abc', '-1', '1.5', '1e3', '', -3, 2.5, NaN]) {
        await assert.rejects(() => query({tick: bad}), error => error.message === `tick 必须是非负整数，收到：${bad}`, String(bad));
      }
      assert.equal(overviewCalls.length, mark);
      assert.equal(gameTimeShards.length, clockReads);
      await assert.rejects(() => query({tick: in180, stat: 'energyFoo'}), /未知统计项：energyFoo/);

      // 服务器没给统计：细的一档空、更粗的有数据就用更粗的（带 stat 也一样）。
      responses[8] = {ok: 1};
      assert.equal((await query({tick: in180, stat: 'creepsLost'})).interval, 180);
      // 查过的档全都没数据：给 tick 报没有数据（不是不在范围内）；不给 tick 照常输出空 stats。
      for (const minutes of [8, 180, 1440]) responses[minutes] = {ok: 1};
      mark = overviewCalls.length;
      await assert.rejects(() => query({tick: in180}), error => error.message === '服务器没有返回该房间的统计数据');
      assert.deepEqual(calledSince(mark), [8, 180, 1440]);
      mark = overviewCalls.length;
      await assert.rejects(() => query({tick: in180, interval: 180}), error => error.message === '服务器没有返回该房间的统计数据');
      assert.deepEqual(calledSince(mark), [180]);
      await assert.rejects(() => query({tick: in180, stat: 'creepsLost'}), /服务器没有返回该房间的统计数据/);
      for (const minutes of [8, 180, 1440]) responses[minutes] = {stats: {energyHarvested: []}};
      await assert.rejects(() => query({tick: in180}), error => error.message === '服务器没有返回该房间的统计数据');
      const empty = await query({});
      assert.deepEqual(empty.stats, {energyHarvested: {total: 0, series: []}});
      responses[8] = {ok: 1};
      const noStats = await query({});
      assert.deepEqual(noStats.stats, {});
      assert.equal(noStats.gameTime, gameTime);
    } finally {
      Date.now = realNow;
      for (const key of Object.keys(responses)) delete responses[key];
    }

    // 读不到时钟：统计照常输出，只是没有 tick 相关字段；按 tick 查则直接报错，也不去查统计。
    const brokenClocks = {
      'gameTime 失败': {gameTime: async () => { throw new Error('boom'); }},
      'gameTime 同步抛错': {gameTime: () => { throw new Error('shard must be defined'); }},
      'gameShardsInfo 失败': {gameShardsInfo: async () => { throw new Error('boom'); }},
      '分片没有 tick': {gameShardsInfo: async () => ({shards: [{name: 'shardX'}]})},
      'tick 时长不是正数': {gameShardsInfo: async () => ({shards: [{name: 'shardX', tick: 0}]})},
      '当前 tick 不是数字': {gameTime: async () => ({ok: 1, time: 'x'})},
    };
    for (const [label, overrides] of Object.entries(brokenClocks)) {
      client.context = mockContext(overrides);
      const mark = overviewCalls.length;
      const result = await queries.getRoomStats({target: 'main', shard: 'shardX', room: 'E49N32', interval: String(interval)});
      assert.deepEqual(Object.keys(result), ['target', 'shard', 'room', 'owner', 'interval', 'stats'], label);
      assert.ok(Object.values(result.stats).every(item => item.series.every(cell => !('ticks' in cell))), label);
      assert.equal(result.stats.energyHarvested.total, 145, label);
      assert.equal(overviewCalls.length, mark + 1, label);
      await assert.rejects(() => queries.getRoomStats({target: 'main', shard: 'shardX', room: 'E49N32', tick: gameTime}), /读不到当前 tick 或分片平均 tick 时长，无法按 tick 查询/, label);
      assert.equal(overviewCalls.length, mark + 1, label);
    }
    client.context = mockContext();

    // 房间回放（history）：mock 的 api.history 按 base 返回自造的块，并记录调用。
    {
      const historyOptions = {target: 'main', shard: 'shardX', room: 'E49N32'};
      const queryHistory = options => queries.getRoomHistory({...historyOptions, ...options});
      // 块：base 帧是完整快照，其余帧默认空差异，edits 是 {tick: 差异}
      const makeHistoryChunk = (base, full, edits = {}) => {
        const ticks = {[base]: full};
        for (let tick = base + 1; tick < base + HISTORY_CHUNK; tick += 1) ticks[tick] = edits[tick] ?? {};
        return {timestamp: 1_700_000_000_000, room: 'E49N32', base, ticks};
      };
      const tick = 77_949_750;
      const base = chunkBase(tick);
      const snapshot = {
        c1: {_id: 'c1', type: 'creep', name: 'worker', user: 'uA', x: 1, y: 1, hits: 100},
        c2: {_id: 'c2', type: 'creep', name: 'hauler', user: 'uA', x: 2, y: 2, hits: 100},
        c3: {_id: 'c3', type: 'creep', name: 'raider', user: '2', x: 3, y: 3, hits: 100},
        c4: {_id: 'c4', type: 'creep', name: 'keeper', user: '3', x: 4, y: 4, hits: 100},
        c5: {_id: 'c5', type: 'creep', name: 'ghost', user: 'uB', x: 5, y: 5, hits: 100},
        c6: {_id: 'c6', type: 'creep', name: 'broken', user: 'uC', x: 6, y: 6, hits: 100},
        s1: {_id: 's1', type: 'source', x: 7, y: 7, energy: 3000},
      };
      // 回包里 user 只是 id；userFindById 的回包带 steam 等不该出现在输出里的字段
      const profiles = {
        uA: {ok: 1, user: {_id: 'uA', username: 'alice', badge: {type: 1}, steam: {id: 'steam-secret'}}},
        uB: {ok: 1, user: {error: 'user not found'}},
      };
      const historyCalls = [];
      const findCalls = [];
      let inFlight = 0;
      let maxInFlight = 0;
      let chunkFor = b => makeHistoryChunk(b, snapshot, b === base ? {[tick]: {c1: {x: 9}}, [tick + 1]: {c1: {x: 10}}} : {});
      const historyApi = {
        history: async (room, chunk, shard) => {
          historyCalls.push({room, base: chunk, shard});
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise(resolve => setImmediate(resolve));
          inFlight -= 1;
          return chunkFor(chunk);
        },
        userFindById: async id => {
          findCalls.push(id);
          if (id === 'uC') throw new Error('boom');
          return profiles[id];
        },
      };
      client.context = mockContext(historyApi);

      // 状态模式：只取 tick 所在那一块（按 base 请求），返回和 room --objects 同形状的对象数组，带 username。
      for (const given of [tick, String(tick)]) {
        historyCalls.length = 0;
        findCalls.length = 0;
        const objects = await queryHistory({tick: given});
        assert.deepEqual(historyCalls, [{room: 'E49N32', base, shard: 'shardX'}]);
        assert.ok(Array.isArray(objects));
        assert.equal(objects.length, Object.keys(snapshot).length);
        const byId = id => objects.find(item => item._id === id);
        assert.equal(byId('c1').x, 9); // tick 当帧的差异已经应用，后一帧的不算
        assert.equal(byId('c1').username, 'alice');
        assert.equal(byId('c2').username, 'alice');
        assert.equal(byId('c3').username, 'Invader');
        assert.equal(byId('c4').username, 'Source Keeper');
        for (const id of ['c5', 'c6', 's1']) assert.equal('username' in byId(id), false, id); // 查不到、查询失败、无主
        assert.deepEqual(findCalls.sort(), ['uA', 'uB', 'uC']); // 特殊 id 不查，每个 id 只查一次
        assert.doesNotMatch(JSON.stringify(objects), /steam/);
      }

      // 范围模式：跨块时顺序取两块；记录带 username，跨块那一格只有真正的变化。
      const next = base + HISTORY_CHUNK;
      const moved = {...snapshot, c1: {...snapshot.c1, x: 20}, c3: {...snapshot.c3, x: 33}};
      delete moved.c2;
      chunkFor = b => (b === next ? makeHistoryChunk(b, moved, {[next + 1]: {c1: {x: 21}}}) : makeHistoryChunk(b, snapshot));
      historyCalls.length = 0;
      findCalls.length = 0;
      maxInFlight = 0;
      const records = await queryHistory({tick: next - 1, to: next + 1});
      assert.deepEqual(historyCalls.map(call => call.base), [base, next]);
      assert.equal(maxInFlight, 1);
      assert.deepEqual(records.map(item => [item.tick - next, item.op, item.id, item.username]), [
        [0, 'removed', 'c2', 'alice'],
        [0, 'changed', 'c1', 'alice'],
        [0, 'changed', 'c3', 'Invader'],
        [1, 'changed', 'c1', 'alice'],
      ]);
      assert.deepEqual(records[1].changes, {x: 20});
      assert.equal(records[1].x, 20);
      assert.equal(records[0].name, 'hauler');
      assert.deepEqual(findCalls.sort(), ['uA']);
      assert.doesNotMatch(JSON.stringify(records), /steam/);
      // 数组直接给 --filter / --fields 用，不需要 --pick
      assert.deepEqual(applyOutputOptions(records, {filter: 'op=changed,username=alice', fields: 'tick,id,x'}), [
        {tick: next, id: 'c1', x: 20},
        {tick: next + 1, id: 'c1', x: 21},
      ]);

      // 最大跨度：1000 tick 跨 11 块，逐块顺序请求
      chunkFor = b => makeHistoryChunk(b, snapshot);
      historyCalls.length = 0;
      const to = base + 50 + queries.HISTORY_MAX_SPAN;
      assert.deepEqual(await queryHistory({tick: base + 50, to}), []);
      assert.deepEqual(historyCalls.map(call => call.base), Array.from({length: (chunkBase(to) - base) / HISTORY_CHUNK + 1}, (_, index) => base + index * HISTORY_CHUNK));

      // 直接取块：参数按 (room, base, shard) 传给 api.history
      historyCalls.length = 0;
      assert.equal((await queries.fetchHistoryChunk(historyApi, {room: 'E49N32', shard: 'shardX', base, tick})).base, base);
      assert.deepEqual(historyCalls, [{room: 'E49N32', base, shard: 'shardX'}]);

      // resolveUsernames：去重去空，特殊 id 不发请求，只留字符串 username；单个失败（含同步抛错）不影响其它
      findCalls.length = 0;
      assert.deepEqual(await queries.resolveUsernames(historyApi, [undefined, null, '', 'uA', 'uA', '2', '3', 'uB', 'uC']), {
        uA: {username: 'alice'},
        2: {username: 'Invader'},
        3: {username: 'Source Keeper'},
      });
      assert.deepEqual(findCalls.sort(), ['uA', 'uB', 'uC']);
      assert.deepEqual(await queries.resolveUsernames(historyApi, []), {});
      assert.deepEqual(await queries.resolveUsernames({userFindById: () => { throw new Error('sync'); }}, ['uA']), {});
      assert.deepEqual(await queries.resolveUsernames({userFindById: async () => ({user: {username: 42}})}, ['uA']), {});

      // 取不到时官方返回 404，响应里分不出原因：再读一次当前 tick 来分类。
      const clockShards = [];
      const clockAt = time => async shard => {
        clockShards.push(shard);
        return {ok: 1, time};
      };
      const notFound = () => Object.assign(new Error('Request failed with status code 404'), {status: 404});
      const failingHistory = (error, gameTimeApi) => mockContext({history: async () => { throw error; }, gameTime: gameTimeApi});
      const messageOf = async options => {
        try {
          await queryHistory(options);
        } catch (error) {
          return error.message;
        }
        throw new Error('应该报错');
      };
      const current = 77_949_738;

      client.context = failingHistory(notFound(), clockAt(1_000));
      assert.equal(await messageOf({tick: 5_050}), 'tick 5050 还没到（当前 tick 1000）');
      assert.equal(clockShards.at(-1), 'shardX');
      // 响应对象上带的状态码也认
      client.context = failingHistory(Object.assign(new Error('x'), {response: {status: 404}}), clockAt(1_000));
      assert.equal(await messageOf({tick: 5_050}), 'tick 5050 还没到（当前 tick 1000）');
      // 当前正在进行的这一块还没写完，给出最新能查到的 tick
      client.context = failingHistory(notFound(), clockAt(current));
      assert.equal(
        await messageOf({tick: 77_949_720}),
        `tick 77949720 所在的回放块（77949700～77949799）还没写完；官方每 ${HISTORY_CHUNK} tick 写一块，现在最新能查到 tick ${chunkBase(current) - 1}`,
      );
      // 当前 tick 本身已经走过（只是这一块还没写完），下一个 tick 才算还没到
      assert.match(await messageOf({tick: current}), /还没写完/);
      assert.equal(await messageOf({tick: current + 1}), `tick ${current + 1} 还没到（当前 tick ${current}）`);
      // 更早的块：已经过了保留期
      const expired = /已经过了官方的保留期/;
      const missing = /官方缺了这一块/;
      const veryOld = await messageOf({tick: 77_000_050});
      assert.match(veryOld, /^服务器没有 E49N32 的回放块 77000000～77000099：已经过了官方的保留期/);
      assert.doesNotMatch(veryOld, missing);
      // 保留期内缺块（活跃房间也偶尔整块 404）：比当前 tick 早 1000 左右，不能说成过了保留期
      const absent = await messageOf({tick: 77_948_750});
      assert.match(absent, /^服务器没有 E49N32 的回放块 77948700～77948799：房间那时不活跃，或官方缺了这一块/);
      assert.doesNotMatch(absent, expired);
      // 保留期的分界：块起点距当前 tick 恰好等于 HISTORY_RETENTION_TICKS 算保留期内，再多 1 个 tick 才算过了保留期
      const edgeBase = 77_000_000;
      client.context = failingHistory(notFound(), clockAt(edgeBase + queries.HISTORY_RETENTION_TICKS));
      const atEdge = await messageOf({tick: edgeBase + 50});
      assert.match(atEdge, missing);
      assert.doesNotMatch(atEdge, expired);
      client.context = failingHistory(notFound(), clockAt(edgeBase + queries.HISTORY_RETENTION_TICKS + 1));
      const pastEdge = await messageOf({tick: edgeBase + 50});
      assert.match(pastEdge, expired);
      assert.doesNotMatch(pastEdge, missing);
      client.context = failingHistory(notFound(), clockAt(current));
      // 读不到当前 tick（失败、同步抛错、不是数字）：通用说明
      const generic = '服务器没有 E49N32 的回放块 77949700～77949799（可能还没写完、已过保留期，或房间那时不活跃）';
      for (const gameTimeApi of [
        async () => { throw new Error('boom'); },
        () => { throw new Error('shard must be defined'); },
        async () => ({ok: 1, time: 'x'}),
        async () => ({ok: 1}),
      ]) {
        client.context = failingHistory(notFound(), gameTimeApi);
        assert.equal(await messageOf({tick: 77_949_720}), generic);
      }
      // 范围里后面的块 404：报的是那一块，tick 取这一块里用户要的那一个（不早于块起点）
      client.context = mockContext({
        history: async (room, b) => {
          if (b >= 77_949_800) throw notFound();
          return makeHistoryChunk(b, snapshot);
        },
        gameTime: clockAt(77_949_850),
      });
      assert.equal(
        await messageOf({tick: 77_949_790, to: 77_949_820}),
        `tick 77949800 所在的回放块（77949800～77949899）还没写完；官方每 ${HISTORY_CHUNK} tick 写一块，现在最新能查到 tick 77949799`,
      );

      // 其它错误原样抛出，不读当前 tick，也不改写
      const clockReads = clockShards.length;
      for (const failure of [
        Object.assign(new Error('Request failed with status code 500'), {status: 500}),
        new Error('boom'),
        Object.assign(new Error('rate limited'), {response: {status: 429}}),
      ]) {
        client.context = failingHistory(failure, clockAt(current));
        await assert.rejects(() => queryHistory({tick: 77_949_720}), error => error === failure);
      }
      assert.equal(clockShards.length, clockReads);

      // 参数不对：联网（取 context）之前就报错
      let contexts = 0;
      const inner = mockContext(historyApi);
      client.context = async options => {
        contexts += 1;
        return inner(options);
      };
      const reject = async (options, expected) => {
        await assert.rejects(() => queries.getRoomHistory(options), error => (typeof expected === 'string' ? error.message === expected : expected.test(error.message)), JSON.stringify(options));
      };
      await reject({target: 'main', shard: 'shardX', tick}, 'history 查询需要 room');
      await reject({...historyOptions}, 'history 需要 --tick <tick>（房间回放）；房间统计请用 overview <房间>');
      await reject({...historyOptions, to: tick + 5}, /^history 需要 --tick/);
      for (const bad of ['abc', '-1', '1.5', '', -3, 2.5, NaN]) await reject({...historyOptions, tick: bad}, `--tick 必须是非负整数，收到：${bad}`);
      for (const bad of ['x', '-1', 2.5, '']) await reject({...historyOptions, tick, to: bad}, `--to 必须是非负整数，收到：${bad}`);
      await reject({...historyOptions, tick, to: tick}, `--to 必须大于 --tick（收到 --tick ${tick} --to ${tick}）`);
      await reject({...historyOptions, tick, to: tick - 5}, `--to 必须大于 --tick（收到 --tick ${tick} --to ${tick - 5}）`);
      await reject({...historyOptions, tick, changed: 'hits'}, '--changed 需要配合 --to 使用');
      const span = queries.HISTORY_MAX_SPAN + 1;
      await reject({...historyOptions, tick, to: tick + span}, `--tick 到 --to 最多相隔 ${queries.HISTORY_MAX_SPAN} tick（收到 ${span}）；缩小范围，或分段查询`);
      assert.equal(contexts, 0);
      // 恰好是最大跨度的合法请求才会联网
      assert.deepEqual(await queryHistory({tick, to: tick + queries.HISTORY_MAX_SPAN}), []);
      assert.equal(contexts, 1);
    }
    client.context = mockContext();

    // summarizeMoneyHistory：按类型汇总 Credit 净变化
    {
      const summary = queries.summarizeMoneyHistory([
        {type: 'market.sell', change: 1500.5},
        {type: 'market.fee', change: -75.25},
        {type: 'market.sell', change: 500},
      ]);
      assert.equal(summary.count, 3);
      assert.equal(summary.netChange, 1925.25);
      assert.deepEqual(summary.byType['market.sell'], {count: 2, change: 2000.5});
      assert.deepEqual(summary.byType['market.fee'], {count: 1, change: -75.25});
    }

    // summarizeMarketOrders：过滤零剩余单、排序买卖盘、算价差与成交统计
    {
      const quote = queries.summarizeMarketOrders([
        {_id: 'b1', type: 'buy', price: 10, remainingAmount: 100, roomName: 'W1N1'},
        {_id: 'b2', type: 'buy', price: 12.5, remainingAmount: 200, roomName: 'W2N2'},
        {_id: 'b0', type: 'buy', price: 99, remainingAmount: 0, roomName: 'W3N3'},
        {_id: 's1', type: 'sell', price: 15, remainingAmount: 50, roomName: 'E1N1'},
        {_id: 's2', type: 'sell', price: 14, remainingAmount: 80, roomName: 'E2N2'},
      ], [
        {date: '2026-11-19', avgPrice: 13.2, volume: 5000, stddevPrice: 0.4},
      ], {resource: 'X', limit: 1});
      assert.equal(quote.bestBuy, 12.5);
      assert.equal(quote.bestSell, 14);
      assert.equal(quote.spread, 1.5);
      assert.equal(quote.buyVolume, 300);
      assert.equal(quote.sellVolume, 130);
      assert.equal(quote.topBuys.length, 1);
      assert.equal(quote.topSells[0].id, 's2');
      assert.equal(quote.recentStats.length, 1);
    }

    // formatPvpData / formatNukesData：分片过滤、排序与时间差计算
    {
      const pvp = queries.formatPvpData({
        shards: {
          shard2: {time: 1000, rooms: [{_id: 'W1N1', lastPvpTime: 950}, {_id: 'W2N2', lastPvpTime: 990}]},
          shard0: {time: 2000, rooms: [{_id: 'E1N1', lastPvpTime: 1995}]},
        },
      }, {shard: 'shard2'});
      assert.equal(pvp.count, 2);
      assert.deepEqual(pvp.rooms.map(r => r.room), ['W2N2', 'W1N1']);
      assert.equal(pvp.rooms[0].ticksAgo, 10);

      const nukes = queries.formatNukesData({
        shards: {
          shard2: [
            {_id: 'n1', room: 'W5N5', launchRoomName: 'W1N1', x: 10, y: 20, landTime: 1500},
            {_id: 'n2', room: 'W6N6', launchRoomName: 'W2N2', x: 15, y: 25, landTime: 1200},
          ],
          shard1: [{_id: 'n3', room: 'E1N1', launchRoomName: 'E2N2', x: 5, y: 5, landTime: 900}],
        },
      }, {shard: 'shard2', gameTimeByShard: {shard2: 1000}});
      assert.equal(nukes.count, 2);
      assert.deepEqual(nukes.nukes.map(n => n.id), ['n2', 'n1']);
      assert.equal(nukes.nukes[0].ticksRemaining, 200);
    }

    // buildIncidentTimeline：过滤噪声字段，按 tick 合并 history 与 overview 损失
    {
      const tl = queries.buildIncidentTimeline({
        room: 'W1N1',
        shard: 'shard2',
        fromTick: 100,
        toTick: 120,
        records: [
          {tick: 105, op: 'changed', id: 'c1', type: 'creep', changes: {_fatigue: 2}},
          {tick: 108, op: 'changed', id: 'r1', type: 'structure', structureType: 'rampart', changes: {hits: 5000}},
          {tick: 110, op: 'removed', id: 'c1', type: 'creep', name: 'h1'},
          {tick: 111, op: 'added', id: 't1', type: 'tombstone', name: 'h1'},
        ],
        overviewStats: [
          {creepsLost: 1, tickStart: 102, tickEnd: 115},
          {creepsLost: 0, tickStart: 116, tickEnd: 125},
        ],
      });
      assert.equal(tl.eventCount, 4);
      assert.deepEqual(tl.timeline.map(e => `${e.tick}:${e.kind}`), [
        '102:overview_loss',
        '108:changed',
        '110:removed',
        '111:tombstone',
      ]);

      // 兼容真实 getRoomStats 返回的 {total, series:[{ticks:[start,end], value}]} 对象形态
      const tlFromSeriesObj = queries.buildIncidentTimeline({
        room: 'W19N28',
        shard: 'shardSeason',
        fromTick: 392200,
        toTick: 392250,
        records: [],
        overviewStats: {
          total: 2,
          series: [
            {ticks: [392075, 392188], value: 1},
            {ticks: [392189, 392303], value: 2},
          ],
        },
      });
      assert.equal(tlFromSeriesObj.eventCount, 1);
      assert.deepEqual(tlFromSeriesObj.timeline[0], {
        tick: 392189,
        kind: 'overview_loss',
        creepsLost: 2,
        tickStart: 392189,
        tickEnd: 392303,
      });
    }

    // memoryStats：按字节降序统计一级/二级占用
    {
      const stats = queries.memoryStats({
        small: 1,
        rooms: {W1N1: {a: 'x'.repeat(200)}, W2N2: {b: 'y'.repeat(10)}},
        creeps: {c1: 'z'.repeat(50)},
      });
      assert.equal(stats.keys[0].key, 'rooms');
      assert.equal(stats.keys[0].topChildren[0].key, 'W1N1');
      assert.ok(stats.totalBytes > 250);
      assert.ok(stats.usagePct >= 0);
    }

    // code verify：比对本地文件/目录与线上模块（长度 + SHA-256）
    {
      const tmpDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'sa-code-verify-'));
      try {
        const mainFile = require('node:path').join(tmpDir, 'main.js');
        const mapFile = require('node:path').join(tmpDir, 'main.js.map');
        require('node:fs').writeFileSync(mainFile, 'module.exports.loop = () => {};');
        require('node:fs').writeFileSync(mapFile, '{"version":3}');

        const okRes = queries.verifyCodeModules({
          main: 'module.exports.loop = () => {};',
          'main.js.map': '{"version":3}',
          extra: 'ignored',
        }, tmpDir);
        assert.equal(okRes.ok, true);
        assert.equal(okRes.matched.length, 2);
        assert.equal(okRes.mismatched.length, 0);
        assert.equal(okRes.missingRemote.length, 0);
        assert.deepEqual(okRes.extraRemote, ['extra']);

        const diffRes = queries.verifyCodeModules({main: 'different'}, mainFile);
        assert.equal(diffRes.ok, false);
        assert.equal(diffRes.mismatched.length, 1);
        assert.equal(diffRes.mismatched[0].module, 'main');

        assert.throws(() => queries.verifyCodeModules({}, require('node:path').join(tmpDir, 'nope.js')), /本地路径不存在/);
      } finally {
        require('node:fs').rmSync(tmpDir, {recursive: true, force: true});
      }
    }

    // segment 自动 JSON 解码、--raw 保留原文与 --stats 体积统计
    {
      client.context = mockContext({
        userMemorySegmentGet: async () => ({ok: 1, data: JSON.stringify({tick: 123, cpu: {used: 12.5}})}),
      });
      const decoded = await queries.getSegment({target: 'main', shard: 'shard2', id: '99', stats: true});
      assert.deepEqual(decoded.segments.data, {tick: 123, cpu: {used: 12.5}});
      assert.ok(decoded.stats.data.bytes > 10);
      assert.equal(decoded.stats.data.limitBytes, queries.SEGMENT_LIMIT_BYTES);

      const raw = await queries.getSegment({target: 'main', shard: 'shard2', id: '99', raw: true});
      assert.equal(typeof raw.segments.data, 'string');
    }

    // room 逗号多房间 & market 逗号多资源
    {
      client.context = mockContext({
        gameTime: async () => ({ok: 1, time: 5000}),
        gameRoomObjects: async room => ({
          objects: [{type: 'controller', level: room === 'E48N32' ? 8 : 6, x: 10, y: 10, user: 'u1'}],
          users: {},
        }),
        gameMarketOrders: async res => ({
          list: [{_id: `s_${res}`, type: 'sell', price: res === 'energy' ? 20 : 500, remainingAmount: 1000, roomName: 'E1N1'}],
        }),
        gameMarketStats: async () => ({stats: []}),
      });
      const multiRoom = await queries.getRoom({target: 'main', shard: 'shardX', room: 'E48N32,E45N33'});
      assert.equal(multiRoom.rooms.E48N32.summary.rcl, 8);
      assert.equal(multiRoom.rooms.E45N33.summary.rcl, 6);

      const multiQuote = await queries.getMarketOrders({target: 'main', shard: 'shardX', resource: 'energy,ops'});
      assert.equal(multiQuote.quotes.energy.bestSell, 20);
      assert.equal(multiQuote.quotes.ops.bestSell, 500);
    }

    // stock 帝国/分片资源盘点（含 --boosts / --resource 与多分片汇总）
    {
      client.context = mockContext({
        userRooms: async (_, shard) => ({shards: {[shard]: shard === 'shard2' ? ['W1N1'] : ['E48N32']}}),
        gameRoomObjects: async room => ({
          objects: room === 'W1N1'
            ? [
              {type: 'controller', level: 8, user: 'u1'},
              {type: 'storage', user: 'u1', store: {energy: 50000, XGH2O: 3000}},
              {type: 'lab', _id: 'l1', user: 'u1', store: {XGH2O: 1000, energy: 2000}},
            ]
            : [
              {type: 'controller', level: 7, user: 'u1'},
              {type: 'terminal', user: 'u1', store: {energy: 20000, XKHO2: 1500}},
              {type: 'factory', user: 'u1', level: 1, store: {battery: 500}},
            ],
        }),
      });
      const s2Stock = await queries.getStock({target: 'main', shard: 'shard2'});
      assert.equal(s2Stock.totals.energy, 52000);
      assert.equal(s2Stock.totals.XGH2O, 4000);

      const boostsOnly = await queries.getStock({target: 'main', shard: 'shard2,shardX', boosts: true});
      assert.deepEqual(boostsOnly.totals, {XGH2O: 4000, XKHO2: 1500});
      assert.equal(boostsOnly.shards.shardX.rooms.E48N32.factory.level, 1);
    }

    // history --best-effort：自动截断未写完最新块并跳过缺失 404 块
    {
      const snap = {c1: {_id: 'c1', type: 'creep', name: 'a', user: 'me', x: 5, y: 5, hits: 100}};
      const makeChunk = (b, overrides = {}) => {
        const ticks = {[b]: snap};
        for (let t = b + 1; t < b + 100; t += 1) ticks[t] = overrides[t] || {};
        return {base: b, ticks};
      };
      client.context = mockContext({
        gameTime: async () => ({ok: 1, time: 10350}),
        history: async (room, base) => {
          if (base === 10100) {
            const err = new Error('Not found');
            err.status = 404;
            throw err;
          }
          if (base >= 10300) {
            const err = new Error('Not found');
            err.status = 404;
            throw err;
          }
          return makeChunk(base, base === 10200 ? {10210: {c1: {hits: 50}}} : {});
        },
        userFindById: async () => ({user: {username: 'Me'}}),
      });
      const evs = await queries.getRoomHistory({target: 'main', shard: 'shard2', room: 'W1N1', tick: 10050, to: 10320, bestEffort: true});
      assert.equal(evs.length, 1);
      assert.equal(evs[0].tick, 10210);
      assert.equal(evs[0].changes.hits, 50);
    }

    // status --ping：联网诊断 version / auth / gameTime 推进
    {
      const origOpen = client.openClient;
      const origResolveServer = client.resolveServerConfig;
      let calls = 0;
      client.resolveServerConfig = () => ({server: {url: 'http://127.0.0.1:21025/', email: 'a@b', password: 'secret'}});
      client.openClient = async () => ({
        version: async () => ({protocol: 14, useNativeAuth: false}),
        authMe: async () => ({_id: 'u1', username: 'BotUser'}),
        gameTime: async () => ({time: 100 + (++calls)}),
      });
      try {
        const res = await queries.getStatus({target: 'pserver', ping: true, pingWaitMs: 0});
        assert.equal(res.ok, true);
        assert.equal(res.diagnostics.authMode, 'email/password');
        assert.equal(res.diagnostics.version.protocol, 14);
        assert.equal(res.diagnostics.auth.username, 'BotUser');
        assert.equal(res.diagnostics.gameTime.advancing, true);
      } finally {
        client.openClient = origOpen;
        client.resolveServerConfig = origResolveServer;
      }
    }

    // season shardSeason 回放归档回退、来源控制与错误隔离
    {
      const snap = {c1: {_id: 'c1', type: 'creep', name: 'scout', user: 'u1', x: 10, y: 12, hits: 100}};
      const makeChunk = (b, overrides = {}) => {
        const ticks = {[b]: snap};
        for (let t = b + 1; t < b + 100; t += 1) ticks[t] = overrides[t] || {};
        return {base: b, room: 'W19N28', ticks};
      };
      const jsonResponse = (status, body) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      const err404 = () => Object.assign(new Error('Not found'), {status: 404});

      // 1) shardSeason 官服 404 时自动回退 defaul.to/s12 成功，且保持数组返回值与来源元数据
      const archiveUrls = [];
      client.context = mockContext({
        gameTime: async () => ({ok: 1, time: 400_000}),
        history: async () => { throw err404(); },
        userFindById: async () => ({user: {username: 'SeasonPlayer'}}),
      });
      const archiveRecords = await queries.getRoomHistory({
        target: 'season',
        shard: 'shardSeason',
        room: 'W19N28',
        tick: 22250,
        fetch: async url => {
          archiveUrls.push(url);
          return jsonResponse(200, makeChunk(22200));
        },
      });
      assert.equal(Array.isArray(archiveRecords), true);
      assert.equal(archiveRecords.length, 1);
      assert.equal(archiveRecords[0].username, 'SeasonPlayer');
      assert.equal(archiveRecords.source, 'archive');
      assert.deepEqual(archiveRecords.sources, {official: [], archive: [22200]});
      assert.deepEqual(archiveUrls, ['https://screeps.defaul.to/s12/room-history/shardSeason/W19N28/22200.json']);

      // 2) 官服与归档双 404：保留官服 404 上下文与归档 404 提示
      await assert.rejects(
        () => queries.getRoomHistory({
          target: 'season',
          shard: 'shardSeason',
          room: 'W19N28',
          tick: 22250,
          fetch: async () => jsonResponse(404, {error: 'no history for that room and base'}),
        }),
        error => {
          assert.match(error.message, /保留期|404/);
          assert.match(error.message, /defaul\.to\/s12.*404|归档.*404/);
          return true;
        },
      );

      // 3) 归档超时 / 5xx 错误隔离：单块直接查清晰报错；incident / bestEffort 跨块时绝不破坏官服正常块
      await assert.rejects(
        () => queries.getRoomHistory({
          target: 'season',
          shard: 'shardSeason',
          room: 'W19N28',
          tick: 22250,
          fetch: async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), {name: 'TimeoutError'}); },
        }),
        error => {
          assert.match(error.message, /保留期|404/);
          assert.match(error.message, /defaul\.to\/s12.*超时/);
          return true;
        },
      );

      client.context = mockContext({
        gameTime: async () => ({ok: 1, time: 392_500}),
        history: async (room, base) => {
          if (base === 392100) throw err404();
          return makeChunk(392200, {392210: {c1: {hits: 40}}});
        },
        userFindById: async () => ({user: {username: 'SeasonPlayer'}}),
      });
      const isolatedIncident = await queries.getIncident({
        target: 'season',
        shard: 'shardSeason',
        room: 'W19N28',
        tick: 392150,
        to: 392250,
        fetch: async () => jsonResponse(502, {error: 'bad gateway'}),
      });
      assert.equal(isolatedIncident.source, 'official');
      assert.deepEqual(isolatedIncident.sources, {official: [392200], archive: []});
      assert.ok(isolatedIncident.timeline.some(ev => ev.tick === 392210 && ev.kind === 'changed' && ev.changes?.hits === 40));
      assert.ok(isolatedIncident.warnings?.some(w => /defaul\.to\/s12/.test(w) && /502/.test(w)));

      // 4) 正式服 shard2 官服 404 绝不误打 defaul.to/s12；--source 参数边界校验
      let mainFetchCalls = 0;
      client.context = mockContext({
        gameTime: async () => ({ok: 1, time: 77_950_310}),
        history: async () => { throw err404(); },
      });
      await assert.rejects(
        () => queries.getRoomHistory({
          target: 'main',
          shard: 'shard2',
          room: 'W1N1',
          tick: 77_000_050,
          fetch: async () => {
            mainFetchCalls += 1;
            return jsonResponse(200, {});
          },
        }),
        /保留期/,
      );
      assert.equal(mainFetchCalls, 0);

      await assert.rejects(
        () => queries.getRoomHistory({
          target: 'main',
          shard: 'shard2',
          room: 'W1N1',
          tick: 77_000_050,
          source: 'archive',
          fetch: async () => { mainFetchCalls += 1; return jsonResponse(200, {}); },
        }),
        /仅支持 shardSeason/,
      );
      await assert.rejects(
        () => queries.getRoomHistory({target: 'season', shard: 'shardSeason', room: 'W19N28', tick: 22250, source: 'mirror'}),
        /--source 只支持 auto、official 或 archive/,
      );
      client.context = mockContext({
        gameTime: async () => ({ok: 1, time: 400_000}),
        history: async () => { throw err404(); },
      });
      await assert.rejects(
        () => queries.getRoomHistory({
          target: 'season',
          shard: 'shardSeason',
          room: 'W19N28',
          tick: 22250,
          source: 'official',
          fetch: async () => { mainFetchCalls += 1; return jsonResponse(200, {}); },
        }),
        /保留期/,
      );
      assert.equal(mainFetchCalls, 0);

      // 5) incident 跨块混合来源（块 392100 走归档 + 块 392200 走官服）正确拼接并标记 mixed
      client.context = mockContext({
        gameTime: async () => ({ok: 1, time: 392_500}),
        history: async (room, base) => {
          if (base === 392100) throw err404();
          return makeChunk(392200, {392220: {c1: {hits: 20}}});
        },
        userFindById: async () => ({user: {username: 'SeasonPlayer'}}),
      });
      const mixedIncident = await queries.getIncident({
        target: 'season',
        shard: 'shardSeason',
        room: 'W19N28',
        tick: 392150,
        to: 392250,
        fetch: async url => {
          assert.match(url, /392100\.json$/);
          return jsonResponse(200, makeChunk(392100, {392180: {c1: {hits: 60}}}));
        },
      });
      assert.equal(mixedIncident.source, 'mixed');
      assert.deepEqual(mixedIncident.sources, {official: [392200], archive: [392100]});
      assert.deepEqual(
        mixedIncident.timeline.filter(ev => ev.kind === 'changed').map(ev => ev.tick),
        [392180, 392200, 392220],
      );
    }

    // server-status：/now 与 /series 解析、--shard 过滤、--range 统计与异常报错
    {
      const nowPayload = {
        at: 1797520960442,
        every: 60000,
        since: 1789749414926,
        overall: 'ok',
        summary: 'All systems operational',
        probes: [
          {name: 'website', label: 'Website', ok: true, status: 301, ms: 13, err: null, at: 1797520960442, uptime: {d1: 100, d7: 100, d30: 100}, latency: {p50: 12, p95: 62}},
          {name: 'time:shard2', label: 'Game time, shard2', ok: true, status: 200, ms: 10, err: null, at: 1797520960442, uptime: {d1: 100, d7: 100, d30: 100}, latency: {p50: 8, p95: 20}},
          {name: 'time:shardSeason', label: 'Game time, shardSeason', ok: false, status: 504, ms: 5000, err: 'timeout', at: 1797520960442, uptime: {d1: 95, d7: 98, d30: 99}, latency: {p50: 70, p95: 210}},
        ],
        shards: [
          {name: 'shard2', season: false, tick: 78_000_123, mspt: 2850, median7d: 2600, stalled: false, slow: false, users: 120, rooms: 1800, at: 1797520960442},
          {name: 'shardX', season: false, tick: 65_000_000, mspt: 3100, median7d: 2900, stalled: false, slow: false, users: 80, rooms: 900, at: 1797520960442},
          {name: 'shardSeason', season: true, tick: 392_255, mspt: 1200, median7d: 950, stalled: false, slow: true, users: 45, rooms: 310, at: 1797520960442},
        ],
      };
      const seriesPayload = {
        range: '24h',
        bucket: 300000,
        shards: {
          shard2: [
            [1700000000000, 2400, 2600],
            [1700000300000, 2600, 2900],
            [1700000600000, 2800, 3100],
            [1700000900000, 5200, 6100],
          ],
          shardSeason: [
            [1700000000000, 900, 1000],
            [1700000300000, 1000, 1200],
          ],
        },
        probes: {website: [[1700000000000, 10, 10]]},
        incidents: [
          {name: 'shardSeason', label: 'shardSeason', from: 1700000000000, to: 1700000300000, samples: 1, errors: ['slow']},
          {name: 'shardX', label: 'shardX', from: 1700000000000, to: 1700000300000, samples: 1, errors: ['timeout']},
        ],
      };
      const jsonOk = body => ({ok: true, status: 200, json: async () => body});

      // 默认仅查 /now
      const urls = [];
      const baseStatus = await queries.getServerStatus({
        fetch: async url => {
          urls.push(url);
          return jsonOk(nowPayload);
        },
      });
      assert.deepEqual(urls, ['https://screeps.defaul.to/status/api/now']);
      assert.equal(baseStatus.overall, 'ok');
      assert.equal(baseStatus.shards.length, 3);
      assert.equal(baseStatus.probes.okCount, 2);
      assert.equal(baseStatus.probes.failCount, 1);
      assert.deepEqual(baseStatus.probes.items.website.uptime, {d1: 100, d7: 100, d30: 100});

      // 按 --shard 过滤 + --range 24h 汇总统计
      const rangeUrls = [];
      const filtered = await queries.getServerStatus({
        shard: 'shard2,shardSeason',
        range: '24h',
        fetch: async url => {
          rangeUrls.push(url);
          return url.includes('/series') ? jsonOk(seriesPayload) : jsonOk(nowPayload);
        },
      });
      assert.equal(rangeUrls.length, 2);
      assert.ok(rangeUrls.some(u => u.endsWith('/series?range=24h')));
      assert.deepEqual(filtered.shards.map(s => s.name), ['shard2', 'shardSeason']);
      const s2 = filtered.shards.find(s => s.name === 'shard2');
      assert.equal(s2.series.sampleCount, 4);
      assert.equal(s2.series.minMspt, 2400);
      assert.equal(s2.series.maxMspt, 5200);
      assert.equal(s2.series.worstMaxMspt, 6100);
      assert.equal(s2.series.medianMspt, 2700);
      assert.ok(s2.series.p95Mspt >= 4000);
      assert.deepEqual(filtered.incidents.map(i => i.name), ['shardSeason']);

      // 非法 --range 与未知 --shard 在错误场景给出清晰提示
      let shouldNotFetch = 0;
      await assert.rejects(
        () => queries.getServerStatus({range: '12h', fetch: async () => { shouldNotFetch += 1; }}),
        /--range 只支持 24h、7d 或 30d/,
      );
      assert.equal(shouldNotFetch, 0);

      await assert.rejects(
        () => queries.getServerStatus({shard: 'shard99', fetch: async () => jsonOk(nowPayload)}),
        /未找到分片|未找到 Shard/,
      );

      // 第三方 5xx 与超时清晰报错
      await assert.rejects(
        () => queries.getServerStatus({fetch: async () => ({ok: false, status: 503, json: async () => ({})})}),
        /screeps\.defaul\.to.*503/,
      );
      await assert.rejects(
        () => queries.getServerStatus({fetch: async () => { throw Object.assign(new Error('timeout'), {name: 'TimeoutError'}); }}),
        /screeps\.defaul\.to.*超时/,
      );
    }

    // 私服单分片（pserver）房间/库存/时钟兼容 + 多分片（main）防串扰回归
    {
      // 1) 多分片防串扰反例：main 查询 shardX，回包带 shard2 与顶层 rooms，listRooms 与 getStock 均必须返回空
      const mainConfig = {server: 'main', app: 'default', shards: ['shard0', 'shard1', 'shard2', 'shard3', 'shardX'], defaultShard: 'shard2', codeBranch: 'main'};
      let mainRoomObjectsCalled = 0;
      client.context = async opts => ({
        target: 'main',
        config: mainConfig,
        shard: opts.shard || 'shardX',
        account: {_id: 'u1', username: 'tester'},
        api: {
          userRooms: async () => ({ok: 1, rooms: ['W1N1'], shards: {shard2: ['W1N1']}}),
          gameRoomObjects: async () => { mainRoomObjectsCalled += 1; return {objects: []}; },
        },
      });
      const mainShardXRooms = await queries.listRooms({target: 'main', shard: 'shardX'});
      assert.deepEqual(mainShardXRooms.rooms, []);
      const mainShardXStock = await queries.getStock({target: 'main', shard: 'shardX'});
      assert.equal(mainShardXStock.roomCount, 0);
      assert.deepEqual(mainShardXStock.rooms, {});
      assert.equal(mainRoomObjectsCalled, 0);

      // 2) 飞牛私服真实回包正例：rooms + shards.privSrv + shards[0].name === null
      const pserverConfig = {server: 'pserver', app: 'pserver', shards: ['shard0'], defaultShard: 'shard0', codeBranch: 'default'};
      const pserverGameTime = 50_000;
      const pserverTickMs = 1524.4;
      const pserverNow = Date.UTC(2026, 11, 28, 7, 0, 0);
      const pserverSlot = Math.floor(pserverNow / (8 * 60_000)) + 1;
      const realNow = Date.now;
      Date.now = () => pserverNow;
      try {
        client.context = async opts => ({
          target: 'pserver',
          config: pserverConfig,
          shard: opts.shard || 'shard0',
          account: {_id: 'u-priv', username: 'PrivUser', cpu: 50, cpuShard: {shard0: 50}},
          api: {
            userRooms: async () => ({ok: 1, rooms: ['W3N6', 'W2N4'], shards: {privSrv: ['W3N6', 'W2N4']}}),
            gameRoomObjects: async room => ({
              objects: [
                {type: 'controller', level: 6, user: 'u-priv'},
                {type: 'storage', user: 'u-priv', store: {energy: room === 'W3N6' ? 10000 : 20000}},
              ],
            }),
            gameTime: async () => ({ok: 1, time: pserverGameTime}),
            gameShardsInfo: async () => ({ok: 1, shards: [{cpuLimit: 0, lastTicks: [1524], name: null, rooms: 441, tick: pserverTickMs}]}),
            gameRoomOverview: async () => ({
              owner: {username: 'PrivUser'},
              stats: {
                energyHarvested: [
                  {endTime: pserverSlot - 1, value: 800},
                  {endTime: pserverSlot, value: 300},
                ],
              },
            }),
          },
        });

        const pRooms = await queries.listRooms({target: 'pserver'});
        assert.deepEqual(pRooms.rooms, ['W3N6', 'W2N4']);

        const pStock = await queries.getStock({target: 'pserver'});
        assert.equal(pStock.roomCount, 2);
        assert.equal(pStock.totals.energy, 30000);
        assert.deepEqual(Object.keys(pStock.rooms).sort(), ['W2N4', 'W3N6']);

        const pStats = await queries.getRoomStats({target: 'pserver', room: 'W3N6', tick: pserverGameTime - 5});
        assert.equal(pStats.gameTime, pserverGameTime);
        assert.equal(pStats.tickMs, Math.round(pserverTickMs));
        assert.equal(pStats.stats.energyHarvested.series.length, 1);

        // listShards --cpu 在 name: null 时空安全且不把 null 转成 cpuShard["null"]
        const pShardsCpu = await queries.listShards({target: 'pserver', cpu: true});
        assert.equal(pShardsCpu.shards.length, 1);
        assert.equal(pShardsCpu.shards[0].name, null);
        assert.equal(pShardsCpu.shards[0].allocatedCpu, null);
      } finally {
        Date.now = realNow;
      }

      // 3) 私服空房与异常 gameShardsInfo 边界反例：优雅返回 [] / 无 clock，不抛未捕获异常
      for (const emptyRoomsPayload of [{ok: 1, rooms: [], shards: {}}, {ok: 1}]) {
        client.context = async () => ({
          target: 'pserver',
          config: pserverConfig,
          shard: 'shard0',
          account: {_id: 'u-priv', username: 'PrivUser'},
          api: {
            userRooms: async () => emptyRoomsPayload,
            gameTime: async () => ({ok: 1, time: 1000}),
            gameShardsInfo: async () => ({ok: 1, shards: []}),
            gameRoomOverview: async () => ({owner: null, stats: {energyHarvested: []}}),
          },
        });
        assert.deepEqual((await queries.listRooms({target: 'pserver'})).rooms, []);
        assert.equal((await queries.getStock({target: 'pserver'})).roomCount, 0);
        const noClockStats = await queries.getRoomStats({target: 'pserver', room: 'W3N6'});
        assert.equal('tickMs' in noClockStats, false);
      }

      client.context = async () => ({
        target: 'pserver',
        config: pserverConfig,
        shard: 'shard0',
        account: {_id: 'u-priv', username: 'PrivUser'},
        api: {
          gameTime: async () => ({ok: 1, time: 1000}),
          gameShardsInfo: async () => { throw new Error('shards unavailable'); },
          gameRoomOverview: async () => ({owner: null, stats: {}}),
        },
      });
      const errClockStats = await queries.getRoomStats({target: 'pserver', room: 'W3N6'});
      assert.equal('tickMs' in errClockStats, false);

      // 4) getStatus --ping 脱敏 URL 中的 userinfo 凭据
      const origOpen = client.openClient;
      const origResolveServer = client.resolveServerConfig;
      client.resolveServerConfig = () => ({server: {url: 'http://admin:my-secret-pass@192.168.1.9:21025/', token: 'tok'}});
      client.openClient = async () => ({
        version: async () => ({protocol: 14}),
        authMe: async () => ({_id: 'u1', username: 'BotUser'}),
        gameTime: async () => ({time: 10}),
      });
      try {
        const statusRes = await queries.getStatus({target: 'pserver', ping: true, pingWaitMs: 0});
        assert.equal(statusRes.diagnostics.url, 'http://192.168.1.9:21025/');
        assert.doesNotMatch(JSON.stringify(statusRes), /my-secret-pass/);
      } finally {
        client.openClient = origOpen;
        client.resolveServerConfig = origResolveServer;
      }
    }
  } finally {
    client.context = originalContext;
    client.resolveTarget = originalResolveTarget;
  }
  console.log('共享查询测试通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
