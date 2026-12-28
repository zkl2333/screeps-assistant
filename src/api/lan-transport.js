'use strict';

const {spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const {Duplex} = require('node:stream');
const tls = require('node:tls');
const WebSocket = require('ws');

const DEFAULT_NC_PATH = '/usr/bin/nc';
const UNREACHABLE_CODES = new Set(['EHOSTUNREACH', 'ENETUNREACH']);
const MAX_STDERR_BYTES = 4096;
const KILL_ESCALATION_MS = 300;
const kLanFallback = Symbol('lanFallback');

const activeChildren = new Set();
let exitCleanupRegistered = false;

function registerExitCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const child of activeChildren) {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // 进程退出阶段忽略清理异常
      }
    }
    activeChildren.clear();
  });
}

function activeChildCount() {
  return activeChildren.size;
}

/** 递归判定是否为内核路由不可达错误（兼容 Error.cause 与 AggregateError）。 */
function isUnreachableError(error, seen = new Set()) {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  if (UNREACHABLE_CODES.has(error.code)) return true;
  if (error.cause && isUnreachableError(error.cause, seen)) return true;
  if (Array.isArray(error.errors) && error.errors.some(item => isUnreachableError(item, seen))) return true;
  return false;
}

const VALID_HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*\.?$/;

function normalizeHost(rawHost) {
  if (rawHost === undefined || rawHost === null) return 'localhost';
  if (typeof rawHost !== 'string' || /[\u0000-\u001f\u007f]/.test(rawHost)) {
    throw new Error('无效目标主机：仅允许合法主机名或 IP 地址');
  }
  const trimmed = rawHost.trim();
  if (!trimmed) {
    throw new Error('无效目标主机：仅允许合法主机名或 IP 地址');
  }
  let host = trimmed;
  let bracketed = false;
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!(host.startsWith('[') && host.endsWith(']'))) {
      throw new Error('无效目标主机：仅允许合法主机名或 IP 地址');
    }
    host = host.slice(1, -1);
    bracketed = true;
  }
  if (!host || host.length > 253 || host.startsWith('-') || /[\u0000-\u0020\u007f]/.test(host)) {
    throw new Error('无效目标主机：仅允许合法主机名或 IP 地址');
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 6) return host;
  if (ipVersion === 4) {
    if (bracketed) throw new Error('无效目标主机：仅允许合法主机名或 IP 地址');
    return host;
  }
  const percentIdx = host.indexOf('%');
  if (percentIdx > 0) {
    const addr = host.slice(0, percentIdx);
    const zone = host.slice(percentIdx + 1);
    if (net.isIP(addr) === 6 && /^[A-Za-z0-9._-]+$/.test(zone)) {
      return host;
    }
    throw new Error('无效目标主机：仅允许合法主机名或 IP 地址');
  }
  if (bracketed || !VALID_HOSTNAME_RE.test(host)) {
    throw new Error('无效目标主机：仅允许合法主机名或 IP 地址');
  }
  return host;
}

function normalizePort(rawPort, defaultPort) {
  const port = Number(rawPort || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效目标端口：${String(rawPort).slice(0, 32)}`);
  }
  return port;
}

function canUseNcBinary(ncPath, {existsSync = fs.existsSync, hasCustomSpawn = false} = {}) {
  if (hasCustomSpawn) return true;
  return typeof ncPath === 'string' && ncPath.length > 0 && existsSync(ncPath);
}

/**
 * 基于系统 `/usr/bin/nc` 封装的 net.Socket 兼容 Duplex 流。
 * 供 Node `http.Agent` / `https.Agent`（配合 `tls.connect({socket})`）与 `ws` 复用。
 *
 * 注意：macOS BSD `nc` 在 stdin 收到 EOF 时会立即退出而不等待服务器响应，
 * 因此 `_final` 在可读侧未结束前不会提前关闭 `child.stdin`，而是等待对端关闭或 `destroy()` 清理子进程。
 */
class NcSocket extends Duplex {
  constructor({host, port, ncPath = DEFAULT_NC_PATH, spawnImpl = spawn, ncArgs} = {}) {
    super({allowHalfOpen: false});
    const cleanHost = normalizeHost(host);
    const cleanPort = normalizePort(port, 80);

    this[kLanFallback] = true;
    this.remoteAddress = cleanHost;
    this.remotePort = cleanPort;
    this.remoteFamily = net.isIP(cleanHost) === 6 ? 'IPv6' : 'IPv4';
    this.localAddress = undefined;
    this.localPort = undefined;
    this.bytesRead = 0;
    this.bytesWritten = 0;
    this.connecting = true;
    this._idleTimeoutMs = 0;
    this._idleTimer = null;
    this._closingChild = false;
    this._writeEnded = false;
    this._remoteEnded = false;
    this._lastError = null;
    this._stderr = '';
    this._killTimer = null;
    this._spawned = false;

    const args = ncArgs || ['--', cleanHost, String(cleanPort)];
    let child;
    try {
      child = spawnImpl(ncPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.connecting = false;
      process.nextTick(() => this.destroy(error));
      return;
    }

    this._child = child;
    activeChildren.add(child);
    registerExitCleanup();

    child.once('spawn', () => {
      if (this.destroyed || this._closingChild) return;
      this._spawned = true;
      this.connecting = false;
      this.emit('connect');
      this.emit('ready');
    });

    child.stdout.on('data', chunk => {
      this.bytesRead += chunk.length;
      this._resetIdleTimer();
      if (!this.destroyed && !this.readableEnded) {
        if (!this.push(chunk)) {
          child.stdout.pause();
        }
      }
    });

    child.stdout.on('end', () => {
      this._remoteEnded = true;
      if (!this.destroyed && !this.readableEnded) {
        this.push(null);
      }
      // 对端已关闭读取流：关闭 nc 的 stdin 避免子进程悬挂（allowHalfOpen 为 false，不再继续写）。
      if (child.stdin && !child.stdin.destroyed) {
        try {
          child.stdin.end();
        } catch {
          // 忽略已关闭管道
        }
      }
    });

    child.stdout.on('error', err => {
      if (!this.destroyed && !this._closingChild) this.destroy(err);
    });

    child.stdin.on('error', err => {
      // 忽略主动销毁或对端关闭引起的 EPIPE，避免未捕获异常
      if (!this.destroyed && !this._closingChild) {
        if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) return;
        this.destroy(err);
      }
    });

    child.stderr.on('data', chunk => {
      if (this._stderr.length < MAX_STDERR_BYTES) {
        this._stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - this._stderr.length);
      }
    });
    child.stderr.on('error', () => {});

    child.once('error', err => {
      this.connecting = false;
      this._detachChild();
      if (!this.destroyed) this.destroy(err);
    });

    child.once('exit', () => {
      this._clearKillTimer();
      activeChildren.delete(child);
    });

    child.once('close', (code, signal) => {
      this._detachChild();
      this._clearIdleTimer();
      this.connecting = false;
      if (this.destroyed || this._closingChild) return;
      if (code && code !== 0) {
        const detail = this._stderr.trim();
        const err = new Error(
          `nc 连接 ${cleanHost}:${cleanPort} 失败（退出码 ${code}${detail ? `：${detail}` : ''}）`,
        );
        err.code = this.bytesRead === 0 ? 'ECONNREFUSED' : 'ECONNRESET';
        err.exitCode = code;
        err.signal = signal;
        this.destroy(err);
        return;
      }
      if (!this.readableEnded) this.push(null);
      if (!this.writableEnded) this.end();
      if (!this.destroyed) this.destroy();
    });
  }

  _read() {
    if (this._child?.stdout && !this._child.stdout.destroyed) {
      this._child.stdout.resume();
    }
  }

  _write(chunk, encoding, callback) {
    const stdin = this._child?.stdin;
    if (this.destroyed || !stdin || stdin.destroyed) {
      callback(Object.assign(new Error('NcSocket 已关闭'), {code: 'EPIPE'}));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    this.bytesWritten += buf.length;
    this._resetIdleTimer();
    stdin.write(buf, callback);
  }

  _writev(chunks, callback) {
    const combined = Buffer.concat(chunks.map(({chunk, encoding}) => (
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    )));
    this._write(combined, undefined, callback);
  }

  _final(callback) {
    this._writeEnded = true;
    // 仅当可读侧已结束时才关闭 nc 的 stdin，避免 macOS BSD nc 在收到响应前提前退出。
    if ((this._remoteEnded || this.readableEnded) && this._child?.stdin && !this._child.stdin.destroyed) {
      try {
        this._child.stdin.end();
      } catch {
        // 忽略已关闭管道
      }
    }
    callback();
  }

  _destroy(err, callback) {
    if (err && !this._lastError) this._lastError = err;
    this._closingChild = true;
    this.connecting = false;
    this._clearIdleTimer();
    this._killChild();
    callback(err);
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _resetIdleTimer() {
    this._clearIdleTimer();
    if (this._idleTimeoutMs > 0 && !this.destroyed) {
      this._idleTimer = setTimeout(() => {
        this._idleTimer = null;
        this.emit('timeout');
      }, this._idleTimeoutMs);
    }
  }

  _clearKillTimer() {
    if (this._killTimer) {
      clearTimeout(this._killTimer);
      this._killTimer = null;
    }
  }

  _detachChild() {
    this._clearKillTimer();
    if (this._child) {
      activeChildren.delete(this._child);
    }
  }

  _killChild() {
    const child = this._child;
    if (!child) return;
    try { child.stdin?.destroy(); } catch {}
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}

    if (child.exitCode !== null || child.signalCode !== null) {
      activeChildren.delete(child);
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch {
      activeChildren.delete(child);
      return;
    }

    this._clearKillTimer();
    this._killTimer = setTimeout(() => {
      this._killTimer = null;
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
      activeChildren.delete(child);
    }, KILL_ESCALATION_MS);
    this._killTimer.unref?.();
  }

  setTimeout(msecs, callback) {
    const ms = Number(msecs);
    this._idleTimeoutMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    if (typeof callback === 'function') {
      this.once('timeout', callback);
    }
    this._resetIdleTimer();
    return this;
  }

  setNoDelay() {
    return this;
  }

  setKeepAlive() {
    return this;
  }

  address() {
    return {
      address: this.localAddress,
      family: this.remoteFamily,
      port: this.localPort,
    };
  }

  ref() {
    this._child?.ref?.();
    this._child?.stdin?.ref?.();
    this._child?.stdout?.ref?.();
    this._child?.stderr?.ref?.();
    return this;
  }

  unref() {
    this._child?.unref?.();
    this._child?.stdin?.unref?.();
    this._child?.stdout?.unref?.();
    this._child?.stderr?.unref?.();
    return this;
  }
}

function destroyQuietly(target) {
  if (!target || target.destroyed) return;
  target.on?.('error', () => {});
  target.destroy?.();
}

function terminateWsQuietly(ws) {
  if (!ws) return;
  try {
    ws.removeAllListeners?.();
    ws.on?.('error', () => {});
    if (typeof ws.terminate === 'function') {
      ws.terminate();
    } else if (typeof ws.close === 'function') {
      ws.close();
    }
  } catch {
    // 忽略旧连接销毁异常
  }
}

function openNcConnection({host, port, secure, options, ncPath, spawnImpl, connectTls = tls.connect}) {
  const ncSocket = new NcSocket({host, port, ncPath, spawnImpl});
  if (!secure) return ncSocket;

  const cleanHost = normalizeHost(host);
  const tlsOptions = {...options, socket: ncSocket};
  delete tlsOptions.host;
  delete tlsOptions.hostname;
  delete tlsOptions.port;
  delete tlsOptions.path;
  delete tlsOptions.createConnection;
  if (tlsOptions.servername === undefined) {
    tlsOptions.servername = net.isIP(cleanHost) ? '' : cleanHost;
  }
  let tlsSocket;
  try {
    tlsSocket = connectTls(tlsOptions);
  } catch (error) {
    destroyQuietly(ncSocket);
    throw error;
  }
  tlsSocket[kLanFallback] = true;
  tlsSocket._lanNcSocket = ncSocket;
  tlsSocket.once('close', () => {
    destroyQuietly(ncSocket);
  });
  ncSocket.once('close', () => {
    destroyQuietly(tlsSocket);
  });
  return tlsSocket;
}

function waitForNcSpawn(socket, callback, signal) {
  const baseSocket = socket instanceof NcSocket ? socket : socket._lanNcSocket;
  if (signal?.aborted) {
    destroyQuietly(socket);
    destroyQuietly(baseSocket);
    callback(signal.reason || Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}));
    return;
  }
  if (!(baseSocket instanceof NcSocket) || baseSocket._spawned) {
    callback(null, socket);
    return;
  }
  if (baseSocket.destroyed) {
    destroyQuietly(socket);
    callback(baseSocket._lastError || Object.assign(new Error('nc 连接在建立前已关闭'), {code: 'ECONNRESET'}));
    return;
  }

  let settled = false;
  const cleanup = () => {
    baseSocket.off('connect', onConnect);
    baseSocket.off('error', onError);
    baseSocket.off('close', onClose);
    signal?.removeEventListener('abort', onAbort);
  };
  const onConnect = () => {
    if (settled) return;
    settled = true;
    cleanup();
    callback(null, socket);
  };
  const onError = err => {
    if (settled) return;
    settled = true;
    cleanup();
    if (socket !== baseSocket) destroyQuietly(socket);
    callback(err);
  };
  const onClose = () => {
    if (settled) return;
    settled = true;
    cleanup();
    if (socket !== baseSocket) destroyQuietly(socket);
    callback(baseSocket._lastError || Object.assign(new Error('nc 连接在建立前已关闭'), {code: 'ECONNRESET'}));
  };
  const onAbort = () => {
    if (settled) return;
    settled = true;
    cleanup();
    destroyQuietly(socket);
    destroyQuietly(baseSocket);
    callback(signal.reason || Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}));
  };
  baseSocket.once('connect', onConnect);
  baseSocket.once('error', onError);
  baseSocket.once('close', onClose);
  signal?.addEventListener('abort', onAbort, {once: true});
}

/**
 * 创建具备 EHOSTUNREACH/ENETUNREACH 透明回退能力的传输层：
 * - 正常网络直连零开销，沿用 Node 原生 http.Agent / https.Agent 与 keep-alive；
 * - 仅当原生连接遇到 EHOSTUNREACH/ENETUNREACH 时，自动切换为 NcSocket 并按 host:port 缓存回退标记；
 * - 对 NcSocket 禁用 keep-alive 池化，HTTP 响应结束后立即销毁子进程，避免残留 nc 进程；
 * - 同一套 Agent 可同时被 axios（HTTP/HTTPS）与 ws（WS/WSS）复用。
 */
function createLanTransport(deps = {}) {
  const ncPath = deps.ncPath ?? DEFAULT_NC_PATH;
  const spawnImpl = deps.spawn ?? spawn;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const connectTls = deps.connectTls ?? tls.connect;
  const fallbackHosts = deps.fallbackHosts ?? new Set();
  const hasCustomSpawn = Boolean(deps.spawn);
  const nativeHttpConnect = deps.nativeHttpConnect;
  const nativeHttpsConnect = deps.nativeHttpsConnect;

  const hostKey = (host, port) => `${normalizeHost(host)}:${port}`;

  function createFallbackAwareConnection(agent, superCreateConnection, secure, options, callback) {
    // Unix domain socket 不走 nc 回退
    if (options?.socketPath) {
      return superCreateConnection.call(agent, options, callback);
    }

    let host;
    let port;
    try {
      const rawHost = options?.host !== undefined && options?.host !== ''
        ? options.host
        : (options?.hostname !== undefined && options?.hostname !== '' ? options.hostname : 'localhost');
      host = normalizeHost(rawHost);
      port = normalizePort(options?.port || options?.defaultPort, secure ? 443 : 80);
    } catch (err) {
      if (typeof callback === 'function') {
        callback(err);
        return undefined;
      }
      throw err;
    }
    const key = hostKey(host, port);
    const ncAvailable = canUseNcBinary(ncPath, {existsSync, hasCustomSpawn});
    const doNative = opts => {
      if (secure && nativeHttpsConnect) return nativeHttpsConnect(opts);
      if (!secure && nativeHttpConnect) return nativeHttpConnect(opts);
      return superCreateConnection.call(agent, opts);
    };

    if (typeof callback !== 'function') {
      if (fallbackHosts.has(key) && ncAvailable) {
        return openNcConnection({host, port, secure, options, ncPath, spawnImpl, connectTls});
      }
      return doNative(options);
    }

    if (fallbackHosts.has(key) && ncAvailable) {
      let sock;
      try {
        sock = openNcConnection({host, port, secure, options, ncPath, spawnImpl, connectTls});
      } catch (openErr) {
        callback(openErr);
        return undefined;
      }
      waitForNcSpawn(sock, callback, options?.signal);
      return undefined;
    }

    const signal = options?.signal;
    if (signal?.aborted) {
      callback(signal.reason || Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}));
      return undefined;
    }

    let settled = false;
    const nativeSocket = doNative(options);

    const cleanup = () => {
      nativeSocket.off('connect', onConnect);
      nativeSocket.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyQuietly(nativeSocket);
      callback(signal.reason || Object.assign(new Error('The operation was aborted'), {name: 'AbortError'}));
    };

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(null, nativeSocket);
    };

    const onError = err => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyQuietly(nativeSocket);

      if (!isUnreachableError(err) || !ncAvailable) {
        callback(err);
        return;
      }

      fallbackHosts.add(key);
      let sock;
      try {
        sock = openNcConnection({host, port, secure, options, ncPath, spawnImpl, connectTls});
      } catch (openErr) {
        callback(openErr);
        return;
      }
      waitForNcSpawn(sock, callback, signal);
    };

    nativeSocket.once('connect', onConnect);
    nativeSocket.once('error', onError);
    signal?.addEventListener('abort', onAbort, {once: true});
    return undefined;
  }

  class LanFallbackHttpAgent extends http.Agent {
    createConnection(options, callback) {
      return createFallbackAwareConnection(this, super.createConnection, false, options, callback);
    }

    keepSocketAlive(socket) {
      if (socket && socket[kLanFallback]) return false;
      return super.keepSocketAlive(socket);
    }
  }

  class LanFallbackHttpsAgent extends https.Agent {
    createConnection(options, callback) {
      return createFallbackAwareConnection(this, super.createConnection, true, options, callback);
    }

    keepSocketAlive(socket) {
      if (socket && socket[kLanFallback]) return false;
      return super.keepSocketAlive(socket);
    }
  }

  const httpAgent = new LanFallbackHttpAgent({keepAlive: true});
  const httpsAgent = new LanFallbackHttpsAgent({keepAlive: true});

  return {
    httpAgent,
    httpsAgent,
    fallbackHosts,
    needsFallback: (host, port) => fallbackHosts.has(hostKey(host, port)),
    markFallback: (host, port) => { fallbackHosts.add(hostKey(host, port)); },
    destroy: () => {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}

const sharedFallbackHosts = new Set();
let sharedTransport = null;

function getSharedLanTransport() {
  if (!sharedTransport) {
    sharedTransport = createLanTransport({fallbackHosts: sharedFallbackHosts});
  }
  return sharedTransport;
}

/**
 * 为 ScreepsHttpClient 实例注入局域网 EHOSTUNREACH/ENETUNREACH 透明回退：
 * 1. HTTP/HTTPS：挂载支持回退的 httpAgent / httpsAgent 到 `api._http.defaults`；
 * 2. WebSocket：包装 `api.socket.connect()`，向 `new WebSocket(wsurl, {agent})` 透传同一套 Agent，
 *    使 `logs`、`watch`、`cpu`、`console` 及 `reconnect()` 均自动获得相同回退能力。
 */
function patchLanCompat(api, {transport = getSharedLanTransport(), WebSocketImpl = WebSocket} = {}) {
  if (!api || typeof api !== 'object') return api;

  if (api._http?.defaults) {
    api._http.defaults.httpAgent = transport.httpAgent;
    api._http.defaults.httpsAgent = transport.httpsAgent;
  }

  const socket = api.socket;
  if (socket && typeof socket.connect === 'function') {
    socket.connect = async function patchedConnect() {
      if (!this.http.token) {
        await this.http.auth(new Error('No token! Call api.auth() before connecting the socket!'));
      }
      await new Promise((resolve, reject) => {
        const baseUrl = this.http.server.url.replace(/^http/, 'ws');
        const wsurl = new URL('socket/websocket', baseUrl);
        const agent = wsurl.protocol === 'wss:' ? transport.httpsAgent : transport.httpAgent;
        if (this.ws) {
          const prevWs = this.ws;
          this.ws = null;
          terminateWsQuietly(prevWs);
        }
        let settled = false;
        const ws = new WebSocketImpl(wsurl, {agent});
        this.ws = ws;
        const emitErrorSafely = err => {
          if (this.listenerCount('error') > 0 || settled) {
            this.emit('error', err);
          }
        };
        ws.on('open', () => {
          if (this.ws !== ws) return;
          this.__connected = true;
          this.__reconnecting = false;
          if (this.http.appConfig?.wsResubscribe) {
            this.__subQueue.push(...Object.keys(this.__subs));
          }
          this.emit('connected');
          settled = true;
          resolve(this.auth(this.http.token));
        });
        ws.on('close', () => {
          if (this.ws !== ws) return;
          clearInterval(this.keepAliveInter);
          this.__authed = false;
          this.__connected = false;
          this.emit('disconnected');
          if (!settled) {
            settled = true;
            reject(new Error('WebSocket 在握手完成前关闭'));
            return;
          }
          if (this.http.appConfig?.wsReconnect) {
            this.reconnect().catch(() => {});
          }
        });
        ws.on('error', err => {
          if (this.ws !== ws) return;
          ws.terminate();
          emitErrorSafely(err);
          if (!settled && !this.connected) {
            settled = true;
            reject(err);
          }
        });
        ws.on('unexpected-response', (_req, res) => {
          if (this.ws !== ws) return;
          this.ws = null;
          res?.resume?.();
          terminateWsQuietly(ws);
          const err = new Error(`WS Unexpected Response: ${res.statusCode} ${res.statusMessage}`);
          emitErrorSafely(err);
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        ws.on('message', data => {
          if (this.ws !== ws) return;
          void this.handleMessage(data);
        });
      });
    };
  }

  return api;
}

module.exports = {
  DEFAULT_NC_PATH,
  NcSocket,
  activeChildCount,
  createLanTransport,
  getSharedLanTransport,
  isUnreachableError,
  kLanFallback,
  normalizeHost,
  normalizePort,
  patchLanCompat,
};
