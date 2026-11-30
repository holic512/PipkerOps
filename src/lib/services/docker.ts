/**
 * @file docker.ts
 * @project PipkerOps
 * @module docker-direct-service
 * @description Web/MCP 共享的 Docker 直连、稳定资源目标解析、实例操作记录及 Agent 结果对账。
 * @logic 执行前核对当前实例与共享影响；写请求只发送一次，重放保持原目标，Gateway 和快照按序号合并日志。
 * @dependencies Prisma, pinned Agent HTTPS, Docker contracts, authorization
 * @index_tags docker, compose, direct, audit, operation-log
 * @author holic512
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError, authorize, confirm, type Actor } from "../auth";
import { agentDockerRequest, readCredential } from "../agent-connection";
import { canonicalJson, hashToken } from "../crypto";
import { db } from "../db";
import { matchResource } from "../resource-discovery";
import type { ResourceLocator } from "../resource-contracts";
import type { DockerContainer } from "../docker-contracts";
import { discoverResource, resolveResource } from "./resources";
import {
  dockerResultSchemas,
  dockerSnapshotSchema,
  dockerLogSchema,
  type DockerMethod,
} from "../docker-contracts";

export const operationSummarySelect = {
  id: true,
  method: true,
  nodeId: true,
  resourceId: true,
  resolvedContainerIds: true,
  source: true,
  target: true,
  action: true,
  status: true,
  truncated: true,
  startedAt: true,
  finishedAt: true,
  createdAt: true,
} as const;

const operationSelect = {
  ...operationSummarySelect,
  output: true,
  error: true,
  result: true,
} as const;
const active = ["REQUESTED", "RUNNING", "UNKNOWN"] as const;

export async function executeDocker(
  actor: Actor,
  method: DockerMethod,
  params: Record<string, unknown>,
): Promise<unknown> {
  if (method === "docker.operations.list") {
    const nodeId = params.nodeId as string;
    authorize(actor, "docker:read", nodeId);
    return db().dockerOperation.findMany({
      where: {
        nodeId,
        method: { in: ["docker.action", "docker.pull", "compose.deploy"] },
      },
      select: operationSummarySelect,
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  }
  if (method === "docker.operations.get")
    return getDockerOperation(actor, params.id as string);
  const { nodeId, idempotencyKey, confirmed, resourceId, ...payload } = params;
  const writing = ["docker.action", "docker.pull", "compose.deploy"].includes(
    method,
  );
  const dangerous = method === "docker.action" || method === "compose.deploy";
  authorize(
    actor,
    writing ? "docker:write" : "docker:read",
    nodeId as string,
    dangerous,
  );
  if (dangerous) confirm(confirmed);
  const requestHash = hashToken(
    canonicalJson({
      method,
      nodeId,
      payload,
      actorId: actor.userId,
      apiKeyId: actor.apiKeyId ?? null,
      ...(resourceId ? { resourceId } : {}),
    }),
  );
  if (writing) {
    const original = await db().dockerOperation.findUnique({
      where: { idempotencyKey: idempotencyKey as string },
    });
    if (original) {
      if (original.requestHash !== requestHash)
        throw new ApiError(409, "请求标识已用于其他 Docker 操作，请核对原请求");
      return getDockerOperation(actor, original.id);
    }
  }
  let operationResourceId = resourceId as string | undefined;
  let resolvedContainerIds: string[] = [];
  if (method === "docker.action" && !operationResourceId) {
    const first = await db().resource.findFirst({
      where: {
        nodeId: nodeId as string,
        strategy: { not: "unconfirmed" },
        type: { not: "systemd" },
      },
    });
    if (
      first &&
      (await discoverResource(actor, first.id)).identification === "STALE"
    )
      throw new ApiError(409, "节点资源发现失败，请恢复采集后重试");
    const resources = await db().resource.findMany({
      where: { nodeId: nodeId as string, type: { not: "systemd" } },
    });
    const found = resources.filter(
      (r) =>
        Array.isArray(r.instances) &&
        r.instances.some(
          (c) =>
            c &&
            typeof c === "object" &&
            !Array.isArray(c) &&
            (c.id === payload.id || c.name === payload.id),
        ),
    );
    if (found.length > 1)
      throw new ApiError(409, "该实例关联多个资源，请在资源页面核对");
    operationResourceId = found[0]?.id;
  }
  if (operationResourceId) {
    if (method === "compose.deploy") {
      const resource = await discoverResource(actor, operationResourceId);
      if (
        resource.nodeId !== nodeId ||
        resource.strategy !== "compose" ||
        resource.project !== payload.project ||
        resource.identification !== "LOCATED"
      )
        throw new ApiError(409, "Compose 资源或项目已变化，请刷新后重新核对");
      resolvedContainerIds = (resource.instances as { id: string }[]).map(
        (c) => c.id,
      );
    } else {
      const resolved = await resolveResource(
        actor,
        operationResourceId,
        payload.id as string,
      );
      if (resolved.nodeId !== nodeId)
        throw new ApiError(409, "资源所属节点与请求不匹配");
      payload.id = resolved.containerId;
      resolvedContainerIds = [resolved.containerId];
    }
  } else if (method === "docker.action")
    resolvedContainerIds = [payload.id as string];
  const bundle = await dockerConnection(nodeId as string);
  if (!writing) {
    const raw = await agentDockerRequest(bundle, "/v1/docker/query", {
      method,
      params: payload,
    });
    return dockerResultSchemas[
      method as keyof typeof dockerResultSchemas
    ].parse(raw);
  }
  let affectedResources =
    method === "compose.deploy"
      ? await db().resource.findMany({
          where: {
            nodeId: nodeId as string,
          },
          include: {
            applications: {
              include: { application: { select: { name: true } } },
            },
          },
        })
      : operationResourceId
        ? await db().resource.findMany({
            where: { id: operationResourceId },
            include: {
              applications: {
                include: { application: { select: { name: true } } },
              },
            },
          })
        : [];
  if (method === "compose.deploy") {
    const listed = dockerResultSchemas["docker.list"].parse(
      await agentDockerRequest(bundle, "/v1/docker/query", {
        method: "docker.list",
        params: {},
      }),
    );
    const ids: string[] = [];
    const projectContainers: DockerContainer[] = [];
    for (const container of listed.containers) {
      const inspected = dockerResultSchemas["docker.inspect"].parse(
        await agentDockerRequest(bundle, "/v1/docker/query", {
          method: "docker.inspect",
          params: { id: container.id },
        }),
      );
      const detail = inspected.containers[0] as
        | { Id?: string; Config?: { Labels?: Record<string, string> } }
        | undefined;
      if (!detail || detail.Id !== container.id)
        throw new ApiError(409, "项目实例发现不完整，请重新核对");
      if (
        detail.Config?.Labels?.["com.docker.compose.project"] ===
        payload.project
      ) {
        ids.push(container.id);
        projectContainers.push({
          ...container,
          labels: detail.Config!.Labels!,
        });
      }
    }
    affectedResources = affectedResources.filter(
      (r) =>
        r.project === payload.project ||
        matchResource(r as ResourceLocator, projectContainers).instances
          .length > 0,
    );
    resolvedContainerIds = ids;
    operationResourceId ??= affectedResources[0]?.id;
  }
  const candidateId = randomUUID();
  const operation = await db().$transaction(async (tx) => {
    const stored = await tx.dockerOperation.upsert({
      where: { idempotencyKey: idempotencyKey as string },
      update: {},
      create: {
        id: candidateId,
        method,
        nodeId: nodeId as string,
        resourceId: operationResourceId,
        resolvedContainerIds,
        actorId: actor.userId,
        apiKeyId: actor.apiKeyId,
        source: actor.apiKeyId ? "MCP" : "WEB",
        target: String(payload.id ?? payload.project ?? payload.image),
        action: method === "docker.action" ? (payload.action as string) : null,
        idempotencyKey: idempotencyKey as string,
        requestHash,
      },
    });
    if (stored.requestHash !== requestHash)
      throw new ApiError(409, "请求标识已用于其他 Docker 操作，请核对原请求");
    if (stored.id === candidateId)
      await tx.auditEvent.create({
        data: {
          actorId: actor.userId,
          apiKeyId: actor.apiKeyId,
          action: method,
          resourceType: "DockerOperation",
          resourceId: stored.id,
          nodeId: stored.nodeId,
          detail: {
            target: stored.target,
            action: stored.action,
            resourceId: stored.resourceId,
            containerIds: resolvedContainerIds,
            affectedResourceIds: affectedResources.map((r) => r.id),
            affectedApplications: affectedResources.flatMap((r) =>
              r.applications.map((a) => a.application.name),
            ),
          },
        },
      });
    return stored;
  });
  // A repeated request only reconciles its original execution, never resends a command.
  if (operation.id !== candidateId)
    return reconcileOperation(operation.id, operation.nodeId);
  await dispatchOperationSnapshot(
    actor,
    bundle,
    "/v1/docker/operations",
    operation,
    method,
    payload,
  );
  return readOperation(operation.id);
}

export async function executeSystemdOperation(
  actor: Actor,
  params: {
    nodeId: string;
    resourceId: string;
    unitName: string;
    action: "start" | "stop" | "restart" | "reload" | "enable" | "disable";
    confirmed?: boolean;
    idempotencyKey: string;
  },
) {
  const { nodeId, resourceId, unitName, action, confirmed, idempotencyKey } =
    params;
  authorize(actor, "system:write", nodeId, true);
  confirm(confirmed);
  const method = "systemd.action";
  const payload = { name: unitName, action };
  const requestHash = hashToken(
    canonicalJson({
      method,
      nodeId,
      payload,
      actorId: actor.userId,
      apiKeyId: actor.apiKeyId ?? null,
      resourceId,
    }),
  );
  const original = await db().dockerOperation.findUnique({
    where: { idempotencyKey },
  });
  if (original) {
    if (original.requestHash !== requestHash)
      throw new ApiError(409, "请求标识已用于其他服务操作，请核对原请求");
    return getDockerOperation(actor, original.id);
  }
  const resolved = await resolveResource(actor, resourceId, unitName);
  if (resolved.nodeId !== nodeId || resolved.type !== "systemd")
    throw new ApiError(409, "systemd 资源与请求不匹配");
  const bundle = await dockerConnection(nodeId);
  const affectedResources = await db().resource.findMany({
    where: { id: resourceId },
    include: {
      applications: {
        include: { application: { select: { name: true } } },
      },
    },
  });
  const candidateId = randomUUID();
  const operation = await db().$transaction(async (tx) => {
    const stored = await tx.dockerOperation.upsert({
      where: { idempotencyKey },
      update: {},
      create: {
        id: candidateId,
        method,
        nodeId,
        resourceId,
        resolvedContainerIds: [resolved.instanceId],
        actorId: actor.userId,
        apiKeyId: actor.apiKeyId,
        source: actor.apiKeyId ? "MCP" : "WEB",
        target: resolved.instanceId,
        action,
        idempotencyKey,
        requestHash,
      },
    });
    if (stored.requestHash !== requestHash)
      throw new ApiError(409, "请求标识已用于其他服务操作，请核对原请求");
    if (stored.id === candidateId)
      await tx.auditEvent.create({
        data: {
          actorId: actor.userId,
          apiKeyId: actor.apiKeyId,
          action: method,
          resourceType: "DockerOperation",
          resourceId: stored.id,
          nodeId: stored.nodeId,
          detail: {
            target: stored.target,
            action: stored.action,
            resourceId: stored.resourceId,
            instanceIds: [resolved.instanceId],
            affectedResourceIds: affectedResources.map((r) => r.id),
            affectedApplications: affectedResources.flatMap((r) =>
              r.applications.map((a) => a.application.name),
            ),
          },
        },
      });
    return stored;
  });
  if (operation.id !== candidateId)
    return reconcileOperation(operation.id, operation.nodeId);
  await dispatchOperationSnapshot(
    actor,
    bundle,
    "/v1/systemd/operations",
    operation,
    method,
    payload,
  );
  return readOperation(operation.id);
}

async function dispatchOperationSnapshot(
  actor: Actor,
  bundle: Awaited<ReturnType<typeof dockerConnection>>,
  path: string,
  operation: { id: string; nodeId: string; target: string; action: string | null },
  method: string,
  payload: Record<string, unknown>,
) {
  try {
    const snapshot = dockerSnapshotSchema.parse(
      await agentDockerRequest(bundle, path, {
        id: operation.id,
        method,
        params: payload,
      }),
    );
    if (snapshot.id !== operation.id)
      throw new ApiError(502, "Agent 返回的操作身份不匹配");
    await storeDockerSnapshot(operation.nodeId, snapshot);
  } catch (error) {
    const rejected =
      error instanceof ApiError &&
      [400, 403, 404, 409, 422].includes(error.status);
    await db().$transaction(async (tx) => {
      const status = rejected ? "FAILED" : "UNKNOWN";
      const changed = await tx.dockerOperation.updateMany({
        where: { id: operation.id, status: "REQUESTED" },
        data: {
          status,
          finishedAt: rejected ? new Date() : null,
          error:
            error instanceof Error
              ? error.message
              : "未收到 Agent 明确反馈，请查询原操作和实际资源状态",
        },
      });
      if (changed.count)
        await tx.auditEvent.create({
          data: {
            actorId: actor.userId,
            apiKeyId: actor.apiKeyId,
            nodeId: operation.nodeId,
            action: `${method}.result`,
            resourceType: "DockerOperation",
            resourceId: operation.id,
            detail: {
              status,
              target: operation.target,
              action: operation.action,
            },
          },
        });
    });
  }
}

export async function getDockerOperation(actor: Actor, id: string) {
  const operation = await db().dockerOperation.findUnique({
    where: { id },
    select: { nodeId: true, method: true },
  });
  if (!operation) throw new ApiError(404, "操作记录不存在");
  authorize(
    actor,
    operation.method === "systemd.action" ? "system:read" : "docker:read",
    operation.nodeId,
  );
  return reconcileOperation(id, operation.nodeId);
}

async function reconcileOperation(id: string, nodeId: string) {
  const operation = await readOperation(id);
  if (!active.includes(operation.status as (typeof active)[number]))
    return operation;
  try {
    const path =
      operation.method === "systemd.action"
        ? `/v1/systemd/operations/${id}`
        : `/v1/docker/operations/${id}`;
    const snapshot = dockerSnapshotSchema.parse(
      await agentDockerRequest(await dockerConnection(nodeId), path),
    );
    if (snapshot.id !== id)
      throw new ApiError(502, "Agent 返回的操作身份不匹配");
    await storeDockerSnapshot(nodeId, snapshot);
    return readOperation(id);
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status === 404 &&
      operation.status === "REQUESTED"
    ) {
      await db().dockerOperation.updateMany({
        where: { id, status: "REQUESTED" },
        data: {
          status: "UNKNOWN",
          error: "Agent 尚未确认原请求，请检查实际资源状态；不会重新发送操作",
        },
      });
      return readOperation(id);
    }
    return {
      ...operation,
      connectionError:
        error instanceof Error ? error.message : "暂时无法获取 Agent 操作进度",
    };
  }
}

function readOperation(id: string) {
  return db().dockerOperation.findUniqueOrThrow({
    where: { id },
    select: {
      ...operationSelect,
      logs: { orderBy: { sequence: "asc" } },
    },
  });
}

export async function dockerConnection(nodeId: string) {
  const node = await db().node.findUnique({
    where: { id: nodeId },
    select: {
      status: true,
      agentUrl: true,
      agentCaPem: true,
      agentCredentialRef: true,
    },
  });
  if (!node || node.status !== "APPROVED")
    throw new ApiError(409, "节点不可用，请重新选择节点");
  if (!node.agentUrl || !node.agentCaPem || !node.agentCredentialRef)
    throw new ApiError(409, "节点缺少 Agent 接入信息");
  return {
    url: node.agentUrl,
    caPem: node.agentCaPem,
    accessKey: await readCredential(node.agentCredentialRef),
  };
}

export async function storeDockerSnapshot(
  nodeId: string,
  snapshot: z.infer<typeof dockerSnapshotSchema>,
) {
  return db().$transaction(async (tx) => {
    const stored = await tx.dockerOperation.findFirst({
      where: { id: snapshot.id, nodeId, method: snapshot.method },
    });
    if (!stored) return false;
    await tx.dockerOperationLog.createMany({
      data: snapshot.logs.map((entry) => ({
        ...entry,
        operationId: stored.id,
      })),
      skipDuplicates: true,
    });
    const changed = await tx.dockerOperation.updateMany({
      where: { id: stored.id, status: { in: [...active] } },
      data: {
        status: snapshot.status,
        startedAt: snapshot.startedAt,
        finishedAt: snapshot.finishedAt,
        output: snapshot.output,
        error: snapshot.error || null,
        result: snapshot.result as never,
        truncated: snapshot.truncated,
      },
    });
    if (
      changed.count &&
      stored.status !== snapshot.status &&
      ["SUCCEEDED", "FAILED", "UNKNOWN"].includes(snapshot.status)
    )
      await tx.auditEvent.create({
        data: {
          actorId: stored.actorId,
          apiKeyId: stored.apiKeyId,
          nodeId,
          action: `${stored.method}.result`,
          resourceType: "DockerOperation",
          resourceId: stored.id,
          detail: {
            status: snapshot.status,
            target: stored.target,
            action: stored.action,
          },
        },
      });
    return true;
  });
}

export async function storeDockerLog(
  nodeId: string,
  operationId: string,
  raw: unknown,
) {
  const entry = dockerLogSchema.parse(raw);
  const stored = await db().dockerOperation.findFirst({
    where: { id: operationId, nodeId },
    select: { id: true },
  });
  if (stored)
    await db().dockerOperationLog.upsert({
      where: {
        operationId_sequence: { operationId, sequence: entry.sequence },
      },
      create: { ...entry, operationId },
      update: {},
    });
}
