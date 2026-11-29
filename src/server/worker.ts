/**
 * @file worker.ts
 * @project PipkerOps
 * @module background-worker
 * @description 独立运行的后台调度器入口（用于本地开发与专项测试）。
 * @logic 复用 worker-core，并在退出信号时等待在途任务收尾及释放连接。
 * @dependencies worker-core, Prisma, Redis
 * @index_tags worker, cli, dev
 * @author holic512
 */
import { db } from "../lib/db";
import { closeRedis } from "../lib/redis";
import { startWorker } from "./worker-core";
import { installShutdownHandler } from "./shutdown";

const worker = startWorker();
console.log("Worker ready");

installShutdownHandler(async () => {
  await worker.stop();
  closeRedis();
  await db().$disconnect();
});
