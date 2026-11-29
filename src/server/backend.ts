/**
 * @file backend.ts
 * @project PipkerOps
 * @module backend-runner
 * @description 本地开发或测试使用的合并后端入口（单进程同时运行 Gateway 与 Worker）。
 * @logic 共享数据库连接池与 Redis 客户端，统一处理优雅退出。
 * @dependencies gateway-core, worker-core, Prisma, Redis
 * @index_tags backend, gateway, worker, dev
 * @author holic512
 */
import { db } from "../lib/db";
import { closeRedis } from "../lib/redis";
import { startGateway } from "./gateway-core";
import { startWorker } from "./worker-core";
import { installShutdownHandler } from "./shutdown";

const gateway = await startGateway({ listenHttp: true });
const worker = startWorker();
console.log("Backend ready (gateway + worker)");

installShutdownHandler(async () => {
  await Promise.allSettled([gateway.stop(), worker.stop()]);
  closeRedis();
  await db().$disconnect();
});
