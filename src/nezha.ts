// 哪吒探针集成（A 路：官方 nezha-agent 二进制）
//
// 策略：
// - 服务启动后在后台异步拉起，绝不阻塞 HTTP 服务启动；任何一步失败只打日志、不影响节点本体。
// - 首次启动时把官方 agent 二进制下载到临时目录（内存盘/临时盘，实例存活期内有效），
//   写好 config.yml 后以子进程运行；子进程退出后按退避自动重启（探针可自重连）。
// - 24 小时在线：实例常驻保活由 keepawake.ts 的无条件 KeepAwakeGuard 承担（默认开），
//   实例不缩零，探针随实例常驻；本模块的看门狗负责子进程层面的自愈。
// - 自愈看门狗：子进程退出按退避自动重启之外，另有 30 秒周期巡检 + HTTP 请求触发的节流巡检——
//   实例被快照冻结时子进程可能被杀、而父进程恢复时未必能靠 exit 事件察觉，巡检负责把探针重新拉起
//   （含二进制被清后重新下载、启动期下载失败后的持续重试）。
// - 身份钉死：agent uuid 固定（NEZHA_UUID 环境变量可覆盖），不随冷启动/重新部署变化，
//   面板上永远是同一条服务器记录，不再堆重复条目。
// - 日志一律脱敏：任何输出在打印前都会把密钥替换掉。
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

// 回落配置（环境变量优先）。只许出现在本文件，不许写进文档/日志。
const FALLBACK_NEZHA_SERVER = "";
const FALLBACK_NEZHA_KEY = "";
// 身份钉死：agent 的 uuid 固定（环境变量 NEZHA_UUID 可覆盖），冷启动/重新部署不变，
// 避免临时目录被清后随机生成新 uuid、在面板上堆出重复服务器条目。
const FALLBACK_NEZHA_UUID = "";

const AGENT_VERSION = process.env.NEZHA_AGENT_VERSION || "v2.5.0";

function nezhaServer(): string {
  return process.env.NEZHA_SERVER || FALLBACK_NEZHA_SERVER;
}
function nezhaKey(): string {
  return process.env.NEZHA_KEY || FALLBACK_NEZHA_KEY;
}
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
function nezhaUuid(): string {
  const fromEnv = (process.env.NEZHA_UUID || "").trim();
  if (fromEnv && UUID_RE.test(fromEnv)) return fromEnv;
  return FALLBACK_NEZHA_UUID;
}

function log(msg: string): void {
  const key = nezhaKey();
  let out = msg;
  if (key) out = out.split(key).join("***");
  console.log(`[nezha] ${out}`);
}

// ---- 极简 ZIP 解压：只取压缩包里名为 nezha-agent 的单个条目（支持 store / deflate） ----
function extractAgentFromZip(zip: Buffer): Buffer {
  // 找 End Of Central Directory
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 65536; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip: EOCD not found");
  const cdCount = zip.readUInt16LE(eocd + 10);
  let off = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < cdCount; n++) {
    if (zip.readUInt32LE(off) !== 0x02014b50) break;
    const method = zip.readUInt16LE(off + 10);
    const compSize = zip.readUInt32LE(off + 20);
    const nameLen = zip.readUInt16LE(off + 28);
    const extraLen = zip.readUInt16LE(off + 30);
    const commentLen = zip.readUInt16LE(off + 32);
    const localOff = zip.readUInt32LE(off + 42);
    const name = zip.subarray(off + 46, off + 46 + nameLen).toString("utf8");
    if (name === "nezha-agent" || name.endsWith("/nezha-agent")) {
      const lNameLen = zip.readUInt16LE(localOff + 26);
      const lExtraLen = zip.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = zip.subarray(dataStart, dataStart + compSize);
      if (method === 0) return Buffer.from(comp);
      if (method === 8) return inflateRawSync(comp);
      throw new Error(`zip: unsupported method ${method}`);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("zip: nezha-agent entry not found");
}

async function ensureBinary(dir: string): Promise<string> {
  const binPath = join(dir, "nezha-agent");
  try {
    const st = await stat(binPath);
    if (st.size > 1_000_000) {
      // 已有二进制：补一次可执行位（临时盘恢复后权限可能丢失），然后直接复用
      await chmod(binPath, 0o755).catch(() => {});
      return binPath;
    }
  } catch {
    /* 还没下载 */
  }
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const url = `https://github.com/nezhahq/agent/releases/download/${AGENT_VERSION}/nezha-agent_linux_${arch}.zip`;
  log(`downloading agent ${AGENT_VERSION} (${arch}) ...`);
  const resp = await fetch(url, { redirect: "follow" });
  if (!resp.ok) throw new Error(`download failed: HTTP ${resp.status}`);
  const zipBuf = Buffer.from(await resp.arrayBuffer());
  const bin = extractAgentFromZip(zipBuf);
  await writeFile(binPath, bin);
  await chmod(binPath, 0o755);
  log(`agent binary ready (${bin.length} bytes)`);
  return binPath;
}

async function ensureConfig(dir: string): Promise<string> {
  const cfgPath = join(dir, "config.yml");
  const uuidPath = join(dir, "agent-uuid.txt");
  // 身份只来自环境变量/回落常量，永不随机生成；旧随机 uuid 文件一律覆盖，
  // 保证看门狗每次 respawn、每次冷启动写出的都是同一身份。
  const uuid = nezhaUuid();
  await writeFile(uuidPath, uuid).catch(() => {});
  const server = nezhaServer();
  const tls = /(^|:)443$/.test(server.trim());
  const yml = [
    `client_secret: ${nezhaKey()}`,
    "debug: false",
    "disable_auto_update: true",
    "disable_command_execute: true",
    "disable_force_update: true",
    "report_delay: 4",
    `server: ${server}`,
    `tls: ${tls}`,
    `uuid: ${uuid}`,
    "",
  ].join("\n");
  await writeFile(cfgPath, yml, { mode: 0o600 });
  return cfgPath;
}

let child: ChildProcess | null = null;
let stopped = false;
let disabled = false;
let starting = false;
let restartDelay = 5_000;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let lastKickAt = 0;

function agentAlive(): boolean {
  return child !== null && child.exitCode === null && !child.killed;
}

function scheduleRestart(): void {
  if (stopped || disabled || restartTimer) return;
  const delay = restartDelay;
  restartDelay = Math.min(restartDelay * 2, 60_000);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    void ensureAgentRunning("backoff-restart");
  }, delay);
  (restartTimer as unknown as { unref?: () => void }).unref?.();
  log(`restart scheduled in ${Math.round(delay / 1000)}s`);
}

/**
 * 确保探针在跑：活着就无操作；不在就走完整拉起流程
 * （建目录 → 确保二进制，缺失/被清则重新下载 → 写 config → spawn）。
 * 启动期失败不再是一锤子买卖：看门狗会周期性重试到成功为止。
 */
async function ensureAgentRunning(reason: string): Promise<void> {
  if (stopped || disabled || starting || agentAlive()) return;
  starting = true;
  try {
    const dir = process.env.NEZHA_DIR || join(tmpdir(), "nezha-agent");
    await mkdir(dir, { recursive: true });
    const binPath = await ensureBinary(dir);
    const cfgPath = await ensureConfig(dir);
    if (stopped || disabled || agentAlive()) return;
    spawnAgent(binPath, cfgPath);
    log(`agent ensured (reason=${reason})`);
  } catch (err) {
    log(`ensure failed (reason=${reason}, node service unaffected): ${(err as Error).message}`);
    scheduleRestart();
  } finally {
    starting = false;
  }
}

function spawnAgent(binPath: string, cfgPath: string): void {
  if (stopped || disabled) return;
  log("starting agent process ...");
  const spawnedAt = Date.now();
  child = spawn(binPath, ["-c", cfgPath], { stdio: ["ignore", "pipe", "pipe"] });
  const key = nezhaKey();
  const scrub = (chunk: Buffer) => {
    let s = chunk.toString("utf8");
    if (key) s = s.split(key).join("***");
    for (const line of s.split("\n")) {
      const t = line.trim();
      if (t) log(`agent: ${t}`);
    }
  };
  child.stdout?.on("data", scrub);
  child.stderr?.on("data", scrub);
  child.on("error", (err) => log(`agent spawn error: ${err.message}`));
  child.on("exit", (code, signal) => {
    child = null;
    if (stopped || disabled) return;
    // 健康跑满 2 分钟后退出，退避计数清零；短命退出则继续退避
    if (Date.now() - spawnedAt > 120_000) restartDelay = 5_000;
    log(`agent exited (code=${code} signal=${signal})`);
    scheduleRestart();
  });
}

/**
 * 请求入口触发的节流巡检：实例被 HTTP 请求唤醒时顺带确认探针还活着。
 * 节流 10 秒，避免高频请求反复打巡检。
 */
export function kickNezhaWatchdog(): void {
  if (stopped || disabled) return;
  const now = Date.now();
  if (now - lastKickAt < 10_000) return;
  lastKickAt = now;
  if (!agentAlive()) void ensureAgentRunning("request-kick");
}

/** 后台启动哪吒探针 + 看门狗；立即返回，永不抛错。 */
export function startNezha(): void {
  if (process.env.NEZHA_DISABLE === "1") {
    disabled = true;
    log("disabled by NEZHA_DISABLE=1");
    return;
  }
  void ensureAgentRunning("startup");

  // 周期巡检：实例从快照恢复后定时器会继续走，发现子进程不在就重新拉起
  watchdogTimer = setInterval(() => {
    if (!agentAlive()) void ensureAgentRunning("watchdog");
  }, 30_000);
  (watchdogTimer as unknown as { unref?: () => void }).unref?.();

  const shutdown = () => {
    stopped = true;
    if (restartTimer) clearTimeout(restartTimer);
    if (watchdogTimer) clearInterval(watchdogTimer);
    try {
      child?.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
