/** 只读检查实际连接目标、业务表及迁移状态，不输出连接串和凭据。 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { backendUrl } from "../src/lib/config";
import {
  expectedMigrations,
  inspectDatabase,
} from "../src/lib/database-health";

export { inspectDatabase };

async function main() {
  let client: Client | undefined;
  try {
    const expected = await expectedMigrations(
      fileURLToPath(new URL("../prisma/migrations/", import.meta.url)),
    );
    client = new Client({
      connectionString: backendUrl("DATABASE_URL"),
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
    });
    await client.connect();
    const status = await inspectDatabase((sql) => client!.query(sql), expected);
    console.log(JSON.stringify(status, null, 2));
    if (!status.ready) process.exitCode = 1;
  } catch (error) {
    const code = (error as { code?: string }).code;
    const hints: Record<string, string> = {
      "3D000":
        "目标数据库不存在，请先创建 config/app.conf 指定的开发库，再运行 npm run db:init",
      "28P01": "数据库账号或密码不正确",
      "42501": "数据库权限不足",
      ECONNREFUSED:
        "数据库端口拒绝连接，请检查服务及 DATABASE_HOST/DATABASE_PORT",
      ETIMEDOUT: "数据库连接超时，请检查网络及防火墙",
      ENOTFOUND: "数据库地址无法解析，请检查 DATABASE_HOST",
    };
    console.error(
      hints[code ?? ""] ??
        "数据库检查失败，请检查 config/app.conf 的数据库配置、网络及 TLS 设置",
    );
    process.exitCode = 1;
  } finally {
    await client?.end().catch(() => {});
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
