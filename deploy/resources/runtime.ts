/**
 * @file runtime.ts
 * @project PipkerOps
 * @module deployment/runtime
 * @description 单容器运行入口、外部后端预检、建议锁幂等初始化及离线备份恢复。
 * @logic 配置由文本文件载入；ops 启动前加锁完成迁移与管理员初始化再拉起服务；restore 跳过自动迁移。
 * @dependencies Node.js, Prisma, pg, Redis, PostgreSQL 17 client
 * @index_tags deployment, config, init, backup, ops
 * @author holic512
 */
import { Client } from "pg";
import { createClient } from "redis";
import { spawn } from "node:child_process";
import { bootstrapAdmin, withStartupLock } from "../../src/lib/bootstrap";
import { restoreBackup } from "../../src/lib/backup-storage";
import {
  expectedMigrations,
  inspectDatabase,
} from "../../src/lib/database-health";
import { z } from "zod";
import {
  autoBootstrapEnabled,
  autoMigrateEnabled,
  backendUrl,
  validateRuntime,
  redisTlsOptions,
} from "../../src/lib/config";

const role = process.argv[2] ?? "ops";
let stage = "配置校验";
try {
  if (["init", "web", "gateway", "worker"].includes(role)) {
    throw new Error(
      "检测到旧版容器角色参数，请先更新部署脚本后再更新或启动 Ops。",
    );
  }
  if (!["ops", "restore"].includes(role)) throw new Error("未知容器角色");
  process.env.PIPKEROPS_ROLE = role;
  validateRuntime(role === "ops" && autoBootstrapEnabled());
  stage = "PostgreSQL/Redis 连接预检";
  await preflight();
  if (role === "restore") {
    stage = "系统备份恢复";
    const id = z.uuid().parse(process.argv[3]);
    if (process.argv[4] !== "--confirm-empty-target")
      throw new Error("需要显式确认空目标");
    await restoreBackup(id);
    console.log("恢复完成；请核对业务数据与 UNKNOWN 任务后启动应用。");
  } else {
    stage = "数据库初始化";
    await ensureInitialized();
    stage = "ops 运行";
    const opsModule = new URL("./ops.mjs", import.meta.url);
    const { startOps } = (await import(opsModule.href)) as {
      startOps: () => Promise<void>;
    };
    await startOps();
  }
} catch (error) {
  // 驱动和 Prisma 的异常可能携带连接信息；只展示已知配置错误或失败阶段。
  console.error(
    stage === "配置校验"
      ? (error as Error).message
      : `${stage}失败，请检查配置、后端可达性和权限。`,
  );
  process.exitCode = 1;
}

async function ensureInitialized() {
  await withStartupLock(async (client) => {
    if (autoMigrateEnabled()) {
      stage = "数据库迁移";
      await run(process.execPath, [
        "node_modules/prisma/build/index.js",
        "migrate",
        "deploy",
        "--config",
        "prisma.config.mjs",
      ]);
    } else {
      stage = "数据库迁移检查";
      const status = await inspectDatabase(
        (sql) => client.query(sql),
        await expectedMigrations(),
      );
      if (!status.ready) throw new Error(status.reason);
    }
    if (autoBootstrapEnabled()) {
      stage = "管理员初始化";
      await bootstrapAdmin(false);
    }
  });
}

async function preflight() {
  const pg = new Client({
    connectionString: backendUrl("DATABASE_URL"),
    connectionTimeoutMillis: 5000,
    query_timeout: 5000,
  });
  const client = createClient({
    url: backendUrl("REDIS_URL"),
    socket: {
      ...redisTlsOptions(),
      connectTimeout: 5000,
      reconnectStrategy: false,
    },
  });
  client.on("error", () => {});
  try {
    await pg.connect();
    await pg.query("SELECT 1");
    await client.connect();
    await client.ping();
  } finally {
    if (client.isOpen) client.destroy();
    await pg.end().catch(() => {});
  }
}

function run(command: string, args: string[], env = process.env) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    // 后端命令 stderr 不透传，避免 CLI 输出带密码的 URL。
    child.stderr?.resume();
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("子进程失败"));
    });
  });
}
