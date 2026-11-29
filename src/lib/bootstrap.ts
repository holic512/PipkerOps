/**
 * @file bootstrap.ts
 * @project PipkerOps
 * @module initialization
 * @description 并发安全的启动初始化建议锁与幂等初始管理员创建。
 * @logic 使用 PostgreSQL 会话级建议锁串行化迁移和引导，按邮箱幂等写入管理员且绝不覆盖已有账号。
 * @dependencies pg, Prisma, crypto, configuration
 * @index_tags bootstrap, init, advisory-lock, idempotency
 * @author holic512
 */
import { Client } from "pg";
import { backendUrl, configValues, required } from "./config";
import { hashPassword } from "./crypto";
import { db } from "./db";

const STARTUP_LOCK_SQL = "SELECT pg_advisory_lock(hashtext('pipkerops-startup-init'))";
const STARTUP_UNLOCK_SQL =
  "SELECT pg_advisory_unlock(hashtext('pipkerops-startup-init'))";

export async function withStartupLock<T>(
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: backendUrl("DATABASE_URL"),
    connectionTimeoutMillis: 5000,
    query_timeout: 30000,
  });
  let locked = false;
  try {
    await client.connect();
    await client.query(STARTUP_LOCK_SQL);
    locked = true;
    return await work(client);
  } finally {
    if (locked) await client.query(STARTUP_UNLOCK_SQL).catch(() => {});
    await client.end().catch(() => {});
  }
}

export async function bootstrapAdmin(disconnect = false) {
  const email = required("BOOTSTRAP_EMAIL").toLowerCase();
  try {
    const existing = await db().user.findUnique({ where: { email } });
    if (existing) {
      console.log("管理员已存在，未重置密码或权限");
      return { created: false };
    }
    const password = required("BOOTSTRAP_PASSWORD");
    if (password.length < 16 || password.includes("CHANGE_ME"))
      throw new Error("请设置至少16位随机管理员密码");
    try {
      await db().user.create({
        data: {
          email,
          passwordHash: await hashPassword(password),
          displayName: configValues.BOOTSTRAP_NAME ?? "管理员",
          role: "ADMIN",
        },
      });
      console.log("初始管理员已创建；密码仅位于本地环境配置");
      return { created: true };
    } catch (error) {
      if ((error as { code?: string })?.code === "P2002") {
        console.log("管理员已存在，未重置密码或权限");
        return { created: false };
      }
      throw error;
    }
  } finally {
    if (disconnect) await db().$disconnect();
  }
}
