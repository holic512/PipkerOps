/**
 * @file ops.ts
 * @project PipkerOps
 * @module ops-runtime
 * @description 单容器统一主控入口：在同进程内承载 Next.js HTTP/SSE、WebSocket 终端转发、Gateway 与 Worker。
 * @logic 托管 standalone NextServer 请求处理器与 /api/terminal/ws 升级，统一就绪探针与优雅停机。
 * @dependencies Next.js standalone, HTTP, gateway-core, worker-core, Prisma, Redis
 * @index_tags ops, single-container, server, lifecycle
 * @author holic512
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { db } from "../lib/db";
import { closeRedis } from "../lib/redis";
import { startGateway } from "./gateway-core";
import { installShutdownHandler } from "./shutdown";
import { startWorker } from "./worker-core";

export async function startOps() {
  const dir = process.cwd();
  const port = parseInt(process.env.PORT ?? "", 10) || 3000;
  const hostname = process.env.HOSTNAME || "0.0.0.0";
  const parsedKeepAlive = parseInt(process.env.KEEP_ALIVE_TIMEOUT ?? "", 10);
  const keepAliveTimeout =
    Number.isFinite(parsedKeepAlive) && parsedKeepAlive >= 0
      ? parsedKeepAlive
      : undefined;

  (process.env as Record<string, string>).NODE_ENV = "production";
  process.env.NEXT_MANUAL_SIG_HANDLE = "1";

  const requiredFiles = JSON.parse(
    readFileSync(join(dir, ".next", "required-server-files.json"), "utf8"),
  ) as { config: Record<string, unknown> };
  process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(
    requiredFiles.config,
  );

  const require = createRequire(join(dir, "package.json"));
  require("next");
  const { getRequestHandlers } = require(
    "next/dist/server/lib/start-server",
  ) as {
    getRequestHandlers: (opts: {
      dir: string;
      port: number;
      isDev: boolean;
      server: ReturnType<typeof createServer>;
      hostname: string;
      keepAliveTimeout?: number;
    }) => Promise<{
      requestHandler: (
        req: IncomingMessage,
        res: ServerResponse,
      ) => Promise<void>;
      server?: { close: () => Promise<void> };
    }>;
  };

  let stopping = false;

  const httpServer = createServer();
  if (keepAliveTimeout !== undefined) {
    httpServer.keepAliveTimeout = keepAliveTimeout;
  }

  const initialized = await getRequestHandlers({
    dir,
    port,
    isDev: false,
    server: httpServer,
    hostname,
    keepAliveTimeout,
  });

  httpServer.on("request", async (req, res) => {
    try {
      const pathname = req.url?.split("?", 1)[0];
      if (stopping && pathname === "/api/health") {
        res.setHeader("Cache-Control", "no-store");
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "stopping" }));
        return;
      }
      await initialized.requestHandler(req, res);
    } catch {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end("Internal Server Error");
      } else {
        res.destroy();
      }
    }
  });

  const gateway = await startGateway({ listenHttp: false });
  const worker = startWorker();

  httpServer.on("upgrade", (req, socket, head) => {
    if (stopping) {
      socket.destroy();
      return;
    }
    void gateway.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, hostname, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  console.log("PipkerOps ready");

  installShutdownHandler(async () => {
    stopping = true;
    const closed = new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    httpServer.closeIdleConnections?.();
    await Promise.allSettled([gateway.stop(), worker.stop(20000)]);
    await Promise.race([
      closed,
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ]);
    httpServer.closeAllConnections?.();
    await initialized.server?.close().catch(() => {});
    closeRedis();
    await db().$disconnect();
  });
}
