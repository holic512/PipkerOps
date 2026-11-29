import { readdir } from "node:fs/promises";
import { join } from "node:path";

export type DatabaseQuery = (
  sql: string,
) => Promise<{ rows: Record<string, unknown>[] }>;

export async function expectedMigrations(
  directory = join(process.cwd(), "prisma/migrations"),
) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export async function inspectDatabase(
  query: DatabaseQuery,
  expected: string[],
) {
  const {
    rows: [identity],
  } = await query(`
    SELECT current_database() AS database,
      to_regclass('public."User"') IS NOT NULL AS "hasUsers",
      to_regclass('public._prisma_migrations') IS NOT NULL AS "hasMigrations"
  `);
  if (!identity.hasMigrations)
    return {
      database: identity.database,
      ready: false,
      reason: "尚未执行数据库迁移，请运行 npm run db:init",
    };
  const { rows } = await query(`
    SELECT migration_name, finished_at, rolled_back_at FROM public._prisma_migrations
  `);
  const failed = rows.some((row) => !row.finished_at && !row.rolled_back_at);
  const applied = new Set(
    rows
      .filter((row) => row.finished_at && !row.rolled_back_at)
      .map((row) => row.migration_name),
  );
  const pending = expected.filter((name) => !applied.has(name));
  const ready = !!identity.hasUsers && !failed && pending.length === 0;
  return {
    database: identity.database,
    ready,
    applied: applied.size,
    pending,
    reason: failed
      ? "存在失败或未完成的迁移，请先检查迁移状态；不要重置数据库"
      : !identity.hasUsers
        ? "业务表缺失，请检查迁移历史与数据库结构"
        : pending.length
          ? "存在待执行迁移，请运行 npm run db:init"
          : "数据库连接及迁移正常",
  };
}
