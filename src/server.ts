// VLESS + XHTTP 节点服务 —— Prisma Compute（Bun）版
//
// 传输约定（按 Xray 官方 SplitHTTP 规范，session/seq 默认都在 path 里），三种模式全支持：
//   下行：GET  {XPATH}/{sessionId}            长流响应，先回 VLESS 响应头，再回目标数据
//   packet-up 上行：POST {XPATH}/{sessionId}/{seq}   seq 从 0 递增；seq=0 的包带 VLESS 头
//   stream-up 上行：POST {XPATH}/{sessionId}         单请求流式上行（立即回 200 并保持响应打开，
//                                                    周期性写 X 填充防中间盒掐线），下行仍走 GET
//   stream-one：POST {XPATH}                         单请求全双工：请求体流 = VLESS 头+载荷，
//                                                    响应体流 = VLESS 响应头+数据
// 打到秘密路径但形态不对的请求一律按普通网站处理。
//
// 另有一条独立传输：VLESS + HTTPUpgrade（秘密路径 UPGRADE_PATH，见文末 upgrade 事件）：
// HTTP Upgrade 握手（101）之后是裸字节流，无 WS 帧，Xray 与 Shadowrocket 均原生支持。
//
// 伪装：
//   - 根路径与任何未匹配路径返回伪装站首页，不暴露代理特征；
//   - 只有秘密路径走 XHTTP；订阅端点 GET /<UUID> 返回 Base64 的一条 vless 链接。
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { createHash, timingSafeEqual } from "node:crypto";
import service from "./service.ts";
import { HOME_PAGE } from "./homepage.ts";
import { startNezha, kickNezhaWatchdog } from "./nezha.ts";
import { startKeepAwake, releaseKeepAwake } from "./keepawake.ts";

const UUID_STR = process.env.UUID || "";
const XPATH = normalizePath(process.env.XHTTP_PATH || "/media");
const UPGRADE_PATH = normalizePath(process.env.HTTPUPGRADE_PATH || "/upgrade");
const NODE_NAME = process.env.NODE_NAME || "Prisma-JP";
const uuidBytes = Buffer.from(UUID_STR.replace(/-/g, ""), "hex");

function normalizePath(p: string): string {
  let s = p.trim();
  if (!s.startsWith("/")) s = "/" + s;
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

function log(msg: string): void {
  console.log(`[xhttp] ${msg}`);
}

// ---------------- 出站直连（可选经 HTTP 代理 CONNECT，本机受限网络/自备代理时用） ----------------
function outboundProxy(): URL | null {
  const raw =
    process.env.OUTBOUND_PROXY ||
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.all_proxy ||
    process.env.ALL_PROXY ||
    "";
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function dialTarget(host: string, port: number): Promise<net.Socket> {
  const proxy = outboundProxy();
  if (!proxy) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host, port });
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });
  }
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || 3128;
    const s = net.connect({ host: proxy.hostname, port: proxyPort });
    let head = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      head = Buffer.concat([head, d]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx < 0) {
        if (head.length > 16384) {
          s.destroy();
          reject(new Error("proxy CONNECT: oversized response head"));
        }
        return;
      }
      s.off("data", onData);
      const statusLine = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      const rest = head.subarray(idx + 4);
      if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
        s.destroy();
        reject(new Error(`proxy CONNECT failed: ${statusLine}`));
        return;
      }
      if (rest.length) s.unshift(rest);
      resolve(s);
    };
    s.on("data", onData);
    s.once("error", reject);
    s.once("connect", () => {
      let req = `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n`;
      if (proxy.username) {
        const auth = Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString("base64");
        req += `Proxy-Authorization: Basic ${auth}\r\n`;
      }
      req += "\r\n";
      s.write(req);
    });
  });
}

// ---------------- VLESS 头解析 ----------------
interface VlessTarget {
  version: number;
  host: string;
  port: number;
  offset: number;
}

/** 返回 null 表示数据还不完整（等后续分片）；抛错表示协议非法。 */
function parseVlessHeader(buf: Buffer): VlessTarget | null {
  if (buf.length < 1 + 16 + 1 + 1 + 2 + 1) return null;
  const version = buf.readUInt8(0);
  const id = buf.subarray(1, 17);
  if (id.length !== 16 || !timingSafeEqual(id, uuidBytes)) {
    throw new Error("uuid mismatch");
  }
  let off = 17;
  const optLen = buf.readUInt8(off);
  off += 1 + optLen;
  if (buf.length < off + 1 + 2 + 1) return null;
  const command = buf.readUInt8(off);
  off += 1;
  if (command !== 1) throw new Error(`unsupported command ${command} (TCP only)`);
  const port = buf.readUInt16BE(off);
  off += 2;
  const atyp = buf.readUInt8(off);
  off += 1;
  let host: string;
  if (atyp === 1) {
    if (buf.length < off + 4) return null;
    host = Array.from(buf.subarray(off, off + 4)).join(".");
    off += 4;
  } else if (atyp === 2) {
    if (buf.length < off + 1) return null;
    const len = buf.readUInt8(off);
    off += 1;
    if (buf.length < off + len) return null;
    host = buf.subarray(off, off + len).toString("utf8");
    off += len;
  } else if (atyp === 3) {
    if (buf.length < off + 16) return null;
    const seg: string[] = [];
    for (let i = 0; i < 8; i++) seg.push(buf.readUInt16BE(off + i * 2).toString(16));
    host = seg.join(":");
    off += 16;
  } else {
    throw new Error(`unsupported address type ${atyp}`);
  }
  return { version, host, port, offset: off };
}

// ---------------- 会话（packet-up） ----------------
const sessions = new Map<string, Session>();
const SESSION_IDLE_MS = 120_000;

class Session {
  sid: string;
  pending = new Map<number, Buffer>();
  nextSeq = 0;
  chain: Promise<void> = Promise.resolve();
  initBuf: Buffer[] = [];
  initialized = false;
  failed = false;
  version = 0;
  remote: net.Socket | null = null;
  downlink: ServerResponse | null = null;
  vlessHeaderSent = false;
  downBuf: Buffer[] = [];
  downBufBytes = 0;
  lastActivity = Date.now();
  // stream-up / stream-one 用
  streamChain: Promise<void> = Promise.resolve();
  uploadRes: ServerResponse | null = null;
  uploadAttached = false;
  uploadEnded = false;
  padTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(sid: string) {
    this.sid = sid;
  }

  touch(): void {
    this.lastActivity = Date.now();
  }

  feedPacket(seq: number, data: Buffer): Promise<void> {
    this.touch();
    this.chain = this.chain.then(() => this.process(seq, data)).catch(() => {});
    return this.chain;
  }

  /** stream-up / stream-one 的流式上行：单请求内字节天然有序，串行喂入即可。 */
  feedStreamChunk(data: Buffer): void {
    this.touch();
    this.streamChain = this.streamChain
      .then(() => this.processStreamChunk(data))
      .catch(() => {});
  }

  private async processStreamChunk(data: Buffer): Promise<void> {
    if (this.failed) return;
    if (!this.initialized) {
      await this.tryInit(data);
    } else if (data.length) {
      this.remote?.write(data);
    }
  }

  /** 上行流结束：给目标半关闭写端（下行可继续），头还没拼全就直接失败收尾。 */
  endUpload(): void {
    if (this.uploadEnded) return;
    this.uploadEnded = true;
    this.streamChain = this.streamChain
      .then(() => {
        if (this.failed) return;
        if (!this.initialized) {
          this.fail();
          return;
        }
        try {
          this.remote?.end();
        } catch {
          /* ignore */
        }
      })
      .catch(() => {});
  }

  /**
   * stream-up：接管 POST {XPATH}/{sid} 的请求/响应对。
   * 按 Xray 服务端行为：立即回 200 并 flush，保持响应打开（客户端会丢弃响应体），
   * 上行期间每 20–80 秒往响应里写一段 X 填充，防止中间盒按空闲掐线；
   * 会话收尾（cleanup）时才结束这个响应。返回 false 表示已有上行流接入。
   */
  attachUploadStream(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.uploadAttached) return false;
    this.uploadAttached = true;
    this.uploadRes = res;
    this.touch();
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Padding": paddingValue(),
    });
    (res as unknown as { flushHeaders?: () => void }).flushHeaders?.();
    const pad = () => {
      if (this.failed || !this.uploadRes) return;
      try {
        this.uploadRes.write(Buffer.alloc(100 + Math.floor(Math.random() * 400), "X"));
      } catch {
        return;
      }
      this.padTimer = setTimeout(pad, 20_000 + Math.random() * 60_000);
      (this.padTimer as unknown as { unref?: () => void }).unref?.();
    };
    this.padTimer = setTimeout(pad, 20_000 + Math.random() * 60_000);
    (this.padTimer as unknown as { unref?: () => void }).unref?.();
    req.on("data", (chunk: Buffer) => this.feedStreamChunk(chunk));
    req.on("end", () => this.endUpload());
    req.on("error", () => this.cleanup());
    res.on("close", () => {
      // 上行响应被断开（客户端走了）且上行也已结束时才收尾，
      // 否则下行 GET 可能还在用这条会话
      if (this.uploadEnded) this.cleanup();
    });
    return true;
  }

  private async process(seq: number, data: Buffer): Promise<void> {
    if (this.failed) return;
    if (seq < this.nextSeq) return; // 重传的旧包，丢弃
    this.pending.set(seq, data);
    while (this.pending.has(this.nextSeq)) {
      const pkt = this.pending.get(this.nextSeq)!;
      this.pending.delete(this.nextSeq);
      this.nextSeq++;
      if (!this.initialized) {
        const done = await this.tryInit(pkt);
        if (!done) continue; // 头还不完整，等下一个包
        if (this.failed) return;
      } else if (pkt.length) {
        this.remote?.write(pkt);
      }
    }
  }

  /** 返回 true 表示初始化流程已结束（成功或失败），false 表示头还不完整。 */
  private async tryInit(pkt: Buffer): Promise<boolean> {
    this.initBuf.push(pkt);
    const buf = Buffer.concat(this.initBuf);
    let target: VlessTarget | null;
    try {
      target = parseVlessHeader(buf);
    } catch (err) {
      log(`session ${this.sid.slice(0, 8)}: bad vless header: ${(err as Error).message}`);
      this.fail();
      return true;
    }
    if (!target) return false;
    this.initBuf = [];
    this.version = target.version;
    const rest = buf.subarray(target.offset);
    try {
      const socket = await dialTarget(target.host, target.port);
      this.remote = socket;
      this.initialized = true;
      log(`session ${this.sid.slice(0, 8)}: -> ${target.host}:${target.port}`);
      socket.on("data", (chunk: Buffer) => {
        this.touch();
        this.writeDownlink(chunk);
      });
      socket.on("close", () => this.cleanup());
      socket.on("error", () => this.cleanup());
      if (rest.length) socket.write(rest);
      this.flushVlessHeader();
      return true;
    } catch (err) {
      log(`session ${this.sid.slice(0, 8)}: dial failed: ${(err as Error).message}`);
      this.fail();
      return true;
    }
  }

  attachDownlink(res: ServerResponse): boolean {
    if (this.downlink) return false;
    this.downlink = res;
    this.touch();
    res.on("close", () => this.cleanup());
    this.flushVlessHeader();
    if (this.downlink && this.downBuf.length) {
      const bufs = this.downBuf;
      this.downBuf = [];
      this.downBufBytes = 0;
      for (const b of bufs) {
        try {
          this.downlink.write(b);
        } catch {
          this.cleanup();
          break;
        }
      }
    }
    // 下行迟迟等不到上行初始化时收尾，避免挂死连接
    const t = setTimeout(() => {
      if (!this.initialized) this.cleanup();
    }, 30_000);
    (t as unknown as { unref?: () => void }).unref?.();
    return true;
  }

  private flushVlessHeader(): void {
    if (!this.initialized || !this.downlink || this.vlessHeaderSent) return;
    this.vlessHeaderSent = true;
    try {
      this.downlink.write(Buffer.from([this.version, 0]));
    } catch {
      this.cleanup();
    }
  }

  private writeDownlink(chunk: Buffer): void {
    if (!this.downlink) {
      // 下行 GET 还没到时先小量缓冲（上限 512KB），避免丢掉目标的首批响应字节
      if (this.downBufBytes + chunk.length <= 512 * 1024) {
        this.downBuf.push(chunk);
        this.downBufBytes += chunk.length;
      }
      return;
    }
    this.flushVlessHeader();
    try {
      this.downlink.write(chunk);
    } catch {
      this.cleanup();
    }
  }

  fail(): void {
    this.failed = true;
    this.cleanup();
  }

  cleanup(): void {
    if (sessions.get(this.sid) === this) sessions.delete(this.sid);
    if (this.padTimer) {
      clearTimeout(this.padTimer);
      this.padTimer = null;
    }
    try {
      this.remote?.destroy();
    } catch { /* ignore */ }
    try {
      this.downlink?.end();
    } catch { /* ignore */ }
    try {
      if (this.uploadRes && this.uploadRes !== this.downlink) this.uploadRes.end();
    } catch { /* ignore */ }
    this.downlink = null;
    this.uploadRes = null;
    this.remote = null;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.lastActivity > SESSION_IDLE_MS) s.cleanup();
  }
}, 30_000).unref?.();

// ---------------- HTTPUpgrade：101 之后的裸流 VLESS ----------------
/**
 * socket 已完成 101 握手，之后的字节流就是 VLESS 数据本身（无 WS 帧）：
 * 攒够并解析 VLESS 头 → 直连目标 → 先回 VLESS 响应头 → 双向裸转发。
 */
function handleVlessStream(socket: net.Socket, head: Buffer): void {
  const chunks: Buffer[] = [];
  if (head && head.length) chunks.push(head);
  let buffered = head ? head.length : 0;
  let established = false;
  let dead = false;
  let remote: net.Socket | null = null;

  const timer = setTimeout(() => {
    if (!established) {
      dead = true;
      socket.destroy();
    }
  }, 30_000);
  (timer as unknown as { unref?: () => void }).unref?.();

  const teardown = () => {
    dead = true;
    clearTimeout(timer);
    try {
      remote?.destroy();
    } catch { /* ignore */ }
    try {
      socket.destroy();
    } catch { /* ignore */ }
  };

  const onData = (chunk: Buffer) => {
    if (dead || established) return;
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered > 64 * 1024) {
      teardown();
      return;
    }
    const buf = Buffer.concat(chunks);
    let target: VlessTarget | null;
    try {
      target = parseVlessHeader(buf);
    } catch {
      teardown();
      return;
    }
    if (!target) return; // 头还不完整，等下一个 chunk
    established = true;
    clearTimeout(timer);
    socket.off("data", onData);
    const rest = buf.subarray(target.offset);
    const version = target.version;
    log(`httpupgrade: -> ${target.host}:${target.port}`);
    dialTarget(target.host, target.port)
      .then((remoteSocket) => {
        if (dead) {
          remoteSocket.destroy();
          return;
        }
        remote = remoteSocket;
        socket.write(Buffer.from([version, 0]));
        if (rest.length) remote.write(rest);
        socket.on("data", (d: Buffer) => {
          try {
            remote?.write(d);
          } catch { /* teardown via close handlers */ }
        });
        remote.on("data", (d: Buffer) => {
          try {
            socket.write(d);
          } catch { /* teardown via close handlers */ }
        });
        remote.on("close", teardown);
        remote.on("error", teardown);
        socket.resume();
      })
      .catch(() => teardown());
    socket.pause();
  };

  socket.on("data", onData);
  socket.on("error", teardown);
  socket.on("close", () => {
    dead = true;
    clearTimeout(timer);
    try {
      remote?.destroy();
    } catch { /* ignore */ }
  });
  // head 里若已带齐 VLESS 头，立刻处理一次
  if (buffered > 0) onData(Buffer.alloc(0));
}

// ---------------- HTTP 层 ----------------
function serveCamouflage(res: ServerResponse): void {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(HOME_PAGE);
}

function paddingValue(): string {
  const len = 100 + Math.floor(Math.random() * 400);
  return Buffer.alloc(len, "X").toString("base64");
}

/** 订阅内容：两条链接——① XHTTP（mode=auto）② HTTPUpgrade（Shadowrocket 兼容性最佳）。 */
function subscriptionLinks(req: IncomingMessage): string[] {
  const hostHeader = (req.headers.host || "localhost").trim();
  const hostname = hostHeader.split(":")[0];
  const isLocal = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  const name = encodeURIComponent(NODE_NAME);
  const nameHU = encodeURIComponent(`${NODE_NAME}-HU`);
  const xp = encodeURIComponent(XPATH);
  const up = encodeURIComponent(UPGRADE_PATH);
  if (isLocal) {
    return [
      `vless://${UUID_STR}@${hostHeader}?encryption=none&security=none` +
        `&type=xhttp&host=${hostname}&path=${xp}&mode=auto#${name}`,
      `vless://${UUID_STR}@${hostHeader}?encryption=none&security=none` +
        `&type=httpupgrade&host=${hostname}&path=${up}#${nameHU}`,
    ];
  }
  return [
    `vless://${UUID_STR}@${hostname}:443?encryption=none&security=tls&sni=${hostname}&fp=chrome` +
      `&alpn=http/1.1&type=xhttp&host=${hostname}&path=${xp}&mode=auto#${name}`,
    `vless://${UUID_STR}@${hostname}:443?encryption=none&security=tls&sni=${hostname}&fp=chrome` +
      `&alpn=http/1.1&type=httpupgrade&host=${hostname}&path=${up}#${nameHU}`,
  ];
}

function readBody(req: IncomingMessage, cap = 32 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > cap) {
        reject(new Error("packet too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 实例被请求唤醒时顺带巡检哪吒探针（函数内有节流）
  kickNezhaWatchdog();
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;

  // 订阅端点：GET /<UUID>
  if (req.method === "GET" && path === `/${UUID_STR}`) {
    const b64 = Buffer.from(subscriptionLinks(req).join("\n") + "\n", "utf8").toString("base64");
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(b64);
    return;
  }

  // XHTTP 秘密路径：{XPATH}/{sid} 与 {XPATH}/{sid}/{seq}
  if (path === XPATH || path.startsWith(XPATH + "/")) {
    const rest = path.slice(XPATH.length).replace(/^\//, "");
    const parts = rest === "" ? [] : rest.split("/");

    // stream-one：POST {XPATH}，单请求全双工（不进会话表，用完即弃）
    if (req.method === "POST" && parts.length === 0) {
      const s = new Session(`one-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "X-Padding": paddingValue(),
      });
      (res as unknown as { flushHeaders?: () => void }).flushHeaders?.();
      s.attachDownlink(res);
      req.on("data", (chunk: Buffer) => s.feedStreamChunk(chunk));
      req.on("end", () => s.endUpload());
      req.on("error", () => s.cleanup());
      return;
    }

    // 下行：GET {XPATH}/{sid}
    if (req.method === "GET" && parts.length === 1 && parts[0]) {
      const sid = decodeURIComponent(parts[0]);
      let s = sessions.get(sid);
      if (!s) {
        s = new Session(sid);
        sessions.set(sid, s);
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "X-Padding": paddingValue(),
      });
      if (!s.attachDownlink(res)) {
        res.end();
      }
      return;
    }

    // stream-up 上行：POST {XPATH}/{sid}（流式请求体，下行仍走上面的 GET）
    if (req.method === "POST" && parts.length === 1 && parts[0]) {
      const sid = decodeURIComponent(parts[0]);
      let s = sessions.get(sid);
      if (!s) {
        s = new Session(sid);
        sessions.set(sid, s);
      }
      if (!s.attachUploadStream(req, res)) {
        // 同一会话已有上行流在跑，重复接入直接关掉
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
        res.end();
      }
      return;
    }

    // 上行：POST {XPATH}/{sid}/{seq}
    if (req.method === "POST" && parts.length === 2 && parts[0] && /^[0-9]+$/.test(parts[1])) {
      const sid = decodeURIComponent(parts[0]);
      const seq = Number(parts[1]);
      let s = sessions.get(sid);
      if (!s) {
        s = new Session(sid);
        sessions.set(sid, s);
      }
      try {
        const body = await readBody(req);
        await s.feedPacket(seq, body);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          "X-Padding": paddingValue(),
        });
        res.end();
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end();
      }
      return;
    }

    // 其余打到秘密路径但形态不对的请求，按普通网站处理
    serveCamouflage(res);
    return;
  }

  // 其余一切路径：伪装站
  serveCamouflage(res);
}

// 端口读 service.port()；在 Composer 环境外运行时回落到 PORT 环境变量 / 3000
let port = 3000;
try {
  port = service.port();
} catch {
  port = Number(process.env.PORT) || 3000;
}

const server = createServer((req, res) => {
  handle(req, res).catch(() => {
    try {
      if (!res.headersSent) serveCamouflage(res);
    } catch { /* ignore */ }
  });
});
server.headersTimeout = 60_000;
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 75_000;

// HTTPUpgrade 传输：独立秘密路径，101 后裸流转发 VLESS（不走 WS 帧）
server.on("upgrade", (req: IncomingMessage, socket: net.Socket, head: Buffer) => {
  kickNezhaWatchdog();
  let pathname = "";
  try {
    pathname = new URL(req.url || "/", "http://localhost").pathname;
  } catch {
    pathname = "";
  }
  const connHeader = String(req.headers.connection || "").toLowerCase();
  const upgradeHeader = String(req.headers.upgrade || "").toLowerCase();
  if (pathname !== UPGRADE_PATH || !connHeader.includes("upgrade") || upgradeHeader !== "websocket") {
    // 路径/形态不对：按普通服务器拒绝 upgrade 处理，不暴露特征
    try {
      socket.write(
        "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
      socket.destroy();
    } catch { /* ignore */ }
    return;
  }
  let resp =
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Connection: Upgrade\r\n" +
    "Upgrade: websocket\r\n";
  const wsKey = req.headers["sec-websocket-key"];
  if (typeof wsKey === "string" && wsKey) {
    const accept = createHash("sha1")
      .update(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    resp += `Sec-WebSocket-Accept: ${accept}\r\n`;
  }
  resp += "\r\n";
  try {
    socket.write(resp);
  } catch {
    socket.destroy();
    return;
  }
  handleVlessStream(socket, head);
});

server.listen(port, "0.0.0.0", () => {
  log(`listening on 0.0.0.0:${port}, xhttp path ${XPATH} (packet-up/stream-up/stream-one), httpupgrade path ${UPGRADE_PATH}`);
  startKeepAwake();
  startNezha();
});

process.once("SIGTERM", releaseKeepAwake);
process.once("SIGINT", releaseKeepAwake);
