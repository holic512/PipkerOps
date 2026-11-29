/**
 * @file gateway.ts
 * @project PipkerOps
 * @module agent-gateway
 * @description 独立运行的 Agent 网关与终端转发入口（用于本地开发与专项测试）。
 * @logic 复用 gateway-core，并在退出信号时清理 Redis 与数据库连接。
 * @dependencies gateway-core, Prisma, Redis
 * @index_tags gateway, cli, dev
 * @author holic512
 */
import { db } from "../lib/db";
import { closeRedis } from "../lib/redis";
import { startGateway } from "./gateway-core";
import { installShutdownHandler } from "./shutdown";

const gateway = await startGateway({ listenHttp: true });
console.log("Agent connector / terminal gateway ready");

installShutdownHandler(async () => {
  await gateway.stop();
  closeRedis();
  await db().$disconnect();
});
