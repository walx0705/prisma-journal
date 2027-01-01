// 实例常驻保活（KeepAwakeGuard）——用户拍板口径
//
// - 服务启动即获取 guard 并长期持有，实例不缩零、哪吒探针随之 24 小时在线；
//   不随会话开关释放（会话级口径已废弃）。
// - 默认开。环境变量 KEEP_AWAKE=0 时不获取（留作关掉常驻的开关）；
//   不设或设其它值均为开。
// - 代价已知悉：常驻按实例内存全额计 GB-小时，会先于其它项耗尽免费工作区的
//   内存额度池（额度账由主聊天侧另行处置，本模块只负责把保活正确接上）。
// - 接法按官方文档：new KeepAwakeGuard() 创建即向运行时发保活信号，
//   release() 释放（幂等）。进程退出（SIGTERM/SIGINT）时兜底释放一次。
// - 运行时之外（本地）该 SDK 是 no-op 且不抛错；这里仍全程 try/catch，
//   获取/释放失败只记日志，绝不阻塞或拖垮节点服务。
import { KeepAwakeGuard } from "@prisma/compute";

let guard: KeepAwakeGuard | null = null;

export function keepAwakeEnabled(): boolean {
  return process.env.KEEP_AWAKE !== "0";
}

function log(msg: string): void {
  console.log(`[keepawake] ${msg}`);
}

/** 服务启动时调用一次：获取 guard 并持有到进程退出。永不抛错。 */
export function startKeepAwake(): void {
  if (!keepAwakeEnabled()) {
    log("disabled by KEEP_AWAKE=0 (instance will scale to zero when idle)");
    return;
  }
  if (guard) return;
  try {
    guard = new KeepAwakeGuard();
    log("guard acquired at startup, held unconditionally (24/7 keep-awake)");
  } catch (err) {
    guard = null;
    log(`guard acquire failed, ignored: ${(err as Error).message}`);
  }
}

/** 进程退出时兜底释放。 */
export function releaseKeepAwake(): void {
  if (guard) {
    try {
      guard.release();
      log("guard released (shutdown)");
    } catch {
      /* ignore */
    }
    guard = null;
  }
}
