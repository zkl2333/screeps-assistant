'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {EventEmitter} = require('node:events');
const http = require('node:http');
const net = require('node:net');
const axios = require('axios');
const {WebSocketServer} = require('ws');
const {
  NcSocket,
  activeChildCount,
  createLanTransport,
  isUnreachableError,
  patchLanCompat,
} = require('../src/api/lan-transport');

/** 跨平台可移植的伪 nc 子进程：将 stdin/stdout 双向透传到指定 TCP host:port。 */
const BRIDGE_SCRIPT = `
const net = require('node:net');
const args = process.argv.slice(1).filter(a => a !== '--');
const host = args[0];
const port = Number(args[1]);
const sock = net.connect(port, host);
process.stdin.pipe(sock);
sock.pipe(process.stdout);
sock.on('error', err => {
  process.stderr.write(err.message);
  process.exit(1);
});
sock.on('close', () => process.exit(0));
`;

function spawnNodeBridge(_ncPath, args, options) {
  return spawn(process.execPath, ['-e', BRIDGE_SCRIPT, ...args], options);
}

/** 构造在 nextTick 触发指定网络错误码的假原生 socket。 */
function failingNativeConnect(errorFactory) {
  return () => {
    const emitter = new EventEmitter();
    emitter.destroyed = false;
    emitter.destroy = () => { emitter.destroyed = true; };
    process.nextTick(() => emitter.emit('error', errorFactory()));
    return emitter;
  };
}

function waitForZeroChildren(timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (activeChildCount() === 0) return resolve();
      if (Date.now() >= deadline) return reject(new Error(`仍有 ${activeChildCount()} 个未清理的子进程`));
      setTimeout(poll, 20);
    };
    poll();
  });
}

async function runTests() {
  // 1. isUnreachableError：识别直接错误、cause 链、AggregateError，且不误判普通错误、防循环引用。
  assert.equal(isUnreachableError(Object.assign(new Error('host'), {code: 'EHOSTUNREACH'})), true);
  assert.equal(isUnreachableError(Object.assign(new Error('net'), {code: 'ENETUNREACH'})), true);
  assert.equal(
    isUnreachableError(new Error('outer', {cause: Object.assign(new Error('inner'), {code: 'ENETUNREACH'})})),
    true,
  );
  assert.equal(
    isUnreachableError(new AggregateError([
      Object.assign(new Error('refused'), {code: 'ECONNREFUSED'}),
      Object.assign(new Error('host'), {code: 'EHOSTUNREACH'}),
    ], 'all failed')),
    true,
  );
  assert.equal(isUnreachableError(Object.assign(new Error('refused'), {code: 'ECONNREFUSED'})), false);
  assert.equal(isUnreachableError(Object.assign(new Error('timeout'), {code: 'ETIMEDOUT'})), false);
  assert.equal(isUnreachableError(null), false);
  const circular = new Error('loop');
  circular.cause = circular;
  assert.equal(isUnreachableError(circular), false);

  // 2. NcSocket：双向读写、half-close 不提前截断响应、setTimeout、destroy 清理子进程。
  const echoServer = net.createServer(conn => {
    conn.on('data', chunk => {
      if (chunk.toString() === 'ping') {
        setTimeout(() => conn.write('pong'), 20);
      } else if (chunk.toString() === 'close-me') {
        conn.end('bye');
      }
    });
  });
  await new Promise(resolve => echoServer.listen(0, '127.0.0.1', resolve));
  const echoPort = echoServer.address().port;

  try {
    // 2a. 写入后立即 end()（half-close）仍应收到对端响应，并在 destroy 后清理子进程。
    const sock = new NcSocket({host: '127.0.0.1', port: echoPort, spawnImpl: spawnNodeBridge});
    const received = await new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.once('data', chunk => resolve(chunk.toString()));
      sock.end('ping');
    });
    assert.equal(received, 'pong');
    assert.ok(sock.bytesWritten >= 4);
    assert.ok(sock.bytesRead >= 4);

    // 2b. setTimeout 触发超时事件。
    const timedOut = await new Promise(resolve => {
      sock.setTimeout(30, () => resolve(true));
    });
    assert.equal(timedOut, true);
    sock.setTimeout(0);

    // 2c. destroy 立即清理子进程。
    const closed = new Promise(resolve => sock.once('close', resolve));
    sock.destroy();
    await closed;
    await waitForZeroChildren();

    // 2d. 子进程非零退出时透传带退出码与 stderr 的错误并清理。
    const failSock = new NcSocket({
      host: '127.0.0.1',
      port: echoPort,
      spawnImpl: (_p, _a, opts) => spawn(process.execPath, ['-e', 'process.stderr.write("boom-err"); process.exit(2);'], opts),
    });
    const failErr = await new Promise(resolve => failSock.once('error', resolve));
    assert.match(failErr.message, /退出码 2.*boom-err/);
    await waitForZeroChildren();
  } finally {
    echoServer.close();
  }

  // 3. HTTP + WebSocket 端到端回退测试（本地 127.0.0.1 服务）。
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: 1, method: req.method, url: req.url, body}));
    });
  });
  const wss = new WebSocketServer({server, path: '/socket/websocket'});
  wss.on('connection', ws => {
    ws.on('message', msg => {
      const text = msg.toString();
      if (text.startsWith('auth ')) {
        ws.send(`auth ok ${text.slice(5)}`);
      } else {
        ws.send(`echo:${text}`);
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  const baseURL = `http://127.0.0.1:${port}/`;

  try {
    // 3a. 正常环境直连：不触发 fallback、不 spawn 子进程。
    let spawnCount = 0;
    const normalTransport = createLanTransport({
      spawn: (...args) => { spawnCount += 1; return spawnNodeBridge(...args); },
    });
    const normalHttp = axios.create({baseURL, httpAgent: normalTransport.httpAgent});
    const normalRes = await normalHttp.get('/api/version');
    assert.equal(normalRes.data.ok, 1);
    assert.equal(spawnCount, 0);
    assert.equal(normalTransport.fallbackHosts.size, 0);
    normalTransport.destroy();

    // 3b. EHOSTUNREACH 触发透明回退（含 GET + POST body），且同 host:port 第二次直接走回退，响应结束后无残留子进程。
    let nativeAttempts = 0;
    let fallbackSpawns = 0;
    const fallbackTransport = createLanTransport({
      nativeHttpConnect: opts => {
        nativeAttempts += 1;
        return failingNativeConnect(() => Object.assign(new Error('host unreachable'), {code: 'EHOSTUNREACH'}))(opts);
      },
      spawn: (...args) => {
        fallbackSpawns += 1;
        return spawnNodeBridge(...args);
      },
    });
    const fallbackHttp = axios.create({baseURL, httpAgent: fallbackTransport.httpAgent});

    const res1 = await fallbackHttp.get('/api/version');
    assert.equal(res1.data.ok, 1);
    assert.equal(res1.data.url, '/api/version');
    assert.equal(nativeAttempts, 1);
    assert.equal(fallbackSpawns, 1);
    assert.equal(fallbackTransport.needsFallback('127.0.0.1', port), true);

    const res2 = await fallbackHttp.post('/api/auth/signin', {email: 'u@example.com'});
    assert.equal(res2.data.ok, 1);
    assert.equal(res2.data.method, 'POST');
    assert.deepEqual(JSON.parse(res2.data.body), {email: 'u@example.com'});
    assert.equal(nativeAttempts, 1); // 已缓存回退，不再浪费原生连接
    assert.equal(fallbackSpawns, 2);
    await waitForZeroChildren();

    // 3c. AggregateError 包装的 ENETUNREACH 同样触发回退。
    const aggTransport = createLanTransport({
      nativeHttpConnect: failingNativeConnect(() => new AggregateError([
        Object.assign(new Error('net unreachable'), {code: 'ENETUNREACH'}),
      ], 'connect failed')),
      spawn: spawnNodeBridge,
    });
    const aggRes = await axios.create({baseURL, httpAgent: aggTransport.httpAgent}).get('/api/ping');
    assert.equal(aggRes.data.ok, 1);
    await waitForZeroChildren();

    // 3d. 非 EHOSTUNREACH/ENETUNREACH 错误（如 ECONNREFUSED）绝不误吞，也不触发回退。
    let refusedSpawns = 0;
    const refusedTransport = createLanTransport({
      nativeHttpConnect: failingNativeConnect(() => Object.assign(new Error('connection refused'), {code: 'ECONNREFUSED'})),
      spawn: (...args) => { refusedSpawns += 1; return spawnNodeBridge(...args); },
    });
    await assert.rejects(
      () => axios.create({baseURL, httpAgent: refusedTransport.httpAgent}).get('/api/version'),
      err => err.code === 'ECONNREFUSED',
    );
    assert.equal(refusedSpawns, 0);
    assert.equal(refusedTransport.fallbackHosts.size, 0);

    // 3e. nc 不可用时保留原始 EHOSTUNREACH 错误，不掩盖根因。
    const noNcTransport = createLanTransport({
      ncPath: '/nonexistent/nc',
      existsSync: () => false,
      nativeHttpConnect: failingNativeConnect(() => Object.assign(new Error('host unreachable'), {code: 'EHOSTUNREACH'})),
    });
    await assert.rejects(
      () => axios.create({baseURL, httpAgent: noNcTransport.httpAgent}).get('/api/version'),
      err => err.code === 'EHOSTUNREACH',
    );

    // 3f. patchLanCompat 全链路打通 WebSocket（EHOSTUNREACH 自动回退，双向消息收发，disconnect 清理子进程）。
    const wsTransport = createLanTransport({
      nativeHttpConnect: failingNativeConnect(() => Object.assign(new Error('host unreachable'), {code: 'EHOSTUNREACH'})),
      spawn: spawnNodeBridge,
    });
    const fakeSocket = new EventEmitter();
    const receivedWsMessages = [];
    fakeSocket.__connected = false;
    fakeSocket.__reconnecting = false;
    fakeSocket.__authed = false;
    fakeSocket.__subQueue = [];
    fakeSocket.__subs = {};
    Object.defineProperty(fakeSocket, 'connected', {get() { return this.__connected; }});
    fakeSocket.connect = async () => { throw new Error('original connect should be replaced'); };
    fakeSocket.auth = function auth(token) {
      return new Promise(resolve => {
        this._resolveAuth = resolve;
        this.ws.send(`auth ${token}`);
      });
    };
    fakeSocket.handleMessage = function handleMessage(raw) {
      const text = raw.toString();
      receivedWsMessages.push(text);
      if (text.startsWith('auth ok ')) {
        this.__authed = true;
        this._resolveAuth?.();
      } else {
        this.emit('echo', text);
      }
    };
    fakeSocket.disconnect = function disconnect() {
      if (this.ws) {
        this.ws.removeAllListeners();
        this.ws.terminate();
      }
      this.__connected = false;
      this.__authed = false;
    };

    const fakeApi = {
      server: {url: baseURL},
      token: 'secret-tok',
      appConfig: {wsReconnect: false, wsResubscribe: false},
      _http: {defaults: {}},
      socket: fakeSocket,
    };
    fakeSocket.http = fakeApi;

    patchLanCompat(fakeApi, {transport: wsTransport});
    assert.equal(fakeApi._http.defaults.httpAgent, wsTransport.httpAgent);
    assert.equal(fakeApi._http.defaults.httpsAgent, wsTransport.httpsAgent);

    await fakeApi.socket.connect();
    assert.equal(fakeApi.socket.connected, true);
    assert.equal(fakeApi.socket.__authed, true);
    assert.equal(wsTransport.needsFallback('127.0.0.1', port), true);

    const echoPromise = new Promise(resolve => fakeApi.socket.once('echo', resolve));
    fakeApi.socket.ws.send('hello-ws');
    assert.equal(await echoPromise, 'echo:hello-ws');

    fakeApi.socket.disconnect();
    await waitForZeroChildren();

    // 3g. WebSocket 遇 ECONNREFUSED 不误触发 fallback，错误原样抛出。
    let wsRefusedSpawns = 0;
    const wsRefusedTransport = createLanTransport({
      nativeHttpConnect: failingNativeConnect(() => Object.assign(new Error('refused'), {code: 'ECONNREFUSED'})),
      spawn: (...args) => { wsRefusedSpawns += 1; return spawnNodeBridge(...args); },
    });
    const failingSocket = new EventEmitter();
    failingSocket.on('error', () => {});
    failingSocket.__connected = false;
    Object.defineProperty(failingSocket, 'connected', {get() { return this.__connected; }});
    failingSocket.connect = async () => {};
    failingSocket.http = {server: {url: baseURL}, token: 't', appConfig: {wsReconnect: false}};
    patchLanCompat({socket: failingSocket, _http: {defaults: {}}}, {transport: wsRefusedTransport});
    await assert.rejects(() => failingSocket.connect(), err => err.code === 'ECONNREFUSED');
    assert.equal(wsRefusedSpawns, 0);

    // 4. 参数安全与资源清理反例：拒绝以 `-` 开头或含控制字符/凭据的非法 host，绝不传给 nc 子进程；TLS 同步失败与 Abort 均清理子进程。
    {
      let dangerousSpawns = 0;
      const trackingSpawn = (...args) => {
        dangerousSpawns += 1;
        return spawnNodeBridge(...args);
      };
      for (const badHost of ['-e', '-z', '--apple-boundif', '127.0.0.1\n-e', '127.0.0.1\r\n', 'bad host', 'user:secret@127.0.0.1', '', '   ', '[]', 'bad/path']) {
        assert.throws(
          () => new NcSocket({host: badHost, port, spawnImpl: trackingSpawn}),
          err => {
            assert.match(err.message, /无效目标主机/);
            assert.doesNotMatch(err.message, /secret/);
            return true;
          },
          `应拒绝非法 host: ${JSON.stringify(badHost)}`,
        );
      }
      assert.equal(dangerousSpawns, 0);

      // 4b. TLS 包装同步抛错时立即销毁已启动的 NcSocket 子进程，不留残留子进程。
      const tlsFailTransport = createLanTransport({
        nativeHttpsConnect: failingNativeConnect(() => Object.assign(new Error('host unreachable'), {code: 'EHOSTUNREACH'})),
        spawn: spawnNodeBridge,
        connectTls: () => { throw new Error('bad tls options'); },
      });
      await assert.rejects(
        () => new Promise((resolve, reject) => {
          tlsFailTransport.httpsAgent.createConnection({host: '127.0.0.1', port}, (err, sock) => (err ? reject(err) : resolve(sock)));
        }),
        /bad tls options/,
      );
      await waitForZeroChildren();
      tlsFailTransport.destroy();

      // 4c. AbortSignal 取消等待中的 nc 连接时，立即销毁子进程且绝不残留。
      const abortController = new AbortController();
      const abortTransport = createLanTransport({
        nativeHttpConnect: failingNativeConnect(() => Object.assign(new Error('host unreachable'), {code: 'EHOSTUNREACH'})),
        spawn: (...args) => {
          const child = spawnNodeBridge(...args);
          const origOnce = child.once.bind(child);
          child.once = (event, listener) => {
            if (event === 'spawn') {
              // 延后 spawn 就绪事件，稳定覆写“等待 nc 启动期间被 AbortSignal 取消”的时序
              return origOnce(event, () => {
                const t = setTimeout(listener, 50);
                t.unref?.();
              });
            }
            return origOnce(event, listener);
          };
          const abortTimer = setTimeout(() => abortController.abort(Object.assign(new Error('aborted by test'), {name: 'AbortError'})), 10);
          abortTimer.unref?.();
          return child;
        },
      });
      await assert.rejects(
        () => new Promise((resolve, reject) => {
          abortTransport.httpAgent.createConnection({host: '127.0.0.1', port, signal: abortController.signal}, (err, sock) => (err ? reject(err) : resolve(sock)));
        }),
        err => err.name === 'AbortError',
      );
      await waitForZeroChildren();
      abortTransport.destroy();

      // 4d. patchLanCompat 清理旧 WS 引用，且在握手阶段收到 unexpected-response / 无 error 监听时不崩溃并释放连接。
      let terminatedOld = 0;
      let terminatedNew = 0;
      let resumedResp = 0;
      const staleWs = new EventEmitter();
      staleWs.terminate = () => { terminatedOld += 1; };
      class MockUnexpectedWs extends EventEmitter {
        constructor() {
          super();
          process.nextTick(() => {
            this.emit('unexpected-response', {}, {statusCode: 502, statusMessage: 'Bad Gateway', resume: () => { resumedResp += 1; }});
          });
        }
        terminate() {
          terminatedNew += 1;
          process.nextTick(() => this.emit('error', new Error('WebSocket was closed before the connection was established')));
        }
      }
      const wsClient = new EventEmitter();
      wsClient.ws = staleWs;
      wsClient.__connected = false;
      Object.defineProperty(wsClient, 'connected', {get() { return this.__connected; }});
      wsClient.connect = async () => {};
      wsClient.http = {server: {url: baseURL}, token: 'tok', appConfig: {wsReconnect: false}};
      patchLanCompat({socket: wsClient, _http: {defaults: {}}}, {transport: fallbackTransport, WebSocketImpl: MockUnexpectedWs});
      await assert.rejects(() => wsClient.connect(), /WS Unexpected Response: 502 Bad Gateway/);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(terminatedOld, 1);
      assert.equal(terminatedNew, 1);
      assert.equal(resumedResp, 1);

      // 4e. 回归测试（f_de1b883b）：prevWs 处于 CONNECTING 握手期，重连调用 terminate() 同步与异步 emit('error') 均不得触发未捕获异常。
      for (const mode of ['async', 'sync']) {
        let prevTerminated = 0;
        const connectingPrevWs = new EventEmitter();
        connectingPrevWs.readyState = 0; // WebSocket.CONNECTING
        // 模拟旧连接原本挂有监听，随后被 removeAllListeners 清除
        connectingPrevWs.on('error', () => {});
        connectingPrevWs.terminate = () => {
          prevTerminated += 1;
          const err = new Error('WebSocket was closed before the connection was established');
          if (mode === 'sync') {
            connectingPrevWs.emit('error', err);
          } else {
            process.nextTick(() => connectingPrevWs.emit('error', err));
          }
        };

        class MockOpenWs extends EventEmitter {
          constructor() {
            super();
            process.nextTick(() => this.emit('open'));
          }
          terminate() {}
        }

        const reconnectClient = new EventEmitter();
        reconnectClient.ws = connectingPrevWs;
        reconnectClient.__connected = false;
        reconnectClient.__reconnecting = false;
        reconnectClient.__authed = false;
        reconnectClient.__subQueue = [];
        reconnectClient.__subs = {};
        Object.defineProperty(reconnectClient, 'connected', {get() { return this.__connected; }});
        reconnectClient.connect = async () => {};
        reconnectClient.auth = async () => {};
        reconnectClient.http = {server: {url: baseURL}, token: 'tok', appConfig: {wsReconnect: false, wsResubscribe: false}};

        patchLanCompat({socket: reconnectClient, _http: {defaults: {}}}, {transport: fallbackTransport, WebSocketImpl: MockOpenWs});
        await reconnectClient.connect();
        // 让 nextTick 中的异步 error 事件落盘，确认不会抛未捕获异常
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(prevTerminated, 1, `mode=${mode}`);
        assert.equal(reconnectClient.connected, true, `mode=${mode}`);
        assert.equal(connectingPrevWs.listenerCount('error'), 1, `mode=${mode} 应挂载兜底 error 监听`);
      }
    }

    fallbackTransport.destroy();
    aggTransport.destroy();
    refusedTransport.destroy();
    noNcTransport.destroy();
    wsTransport.destroy();
    wsRefusedTransport.destroy();
  } finally {
    wss.close();
    server.close();
  }

  await waitForZeroChildren();
  console.log('局域网回退传输层测试通过');
}

runTests().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
