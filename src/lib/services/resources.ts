/**
 * @file resources.ts
 * @project PipkerOps
 * @module stable-resource-service
 * @description 节点内持久资源登记、严格发现、共享应用关联、systemd 服务纳管与实例解析。
 * @logic Docker 与 systemd 发现通道完全隔离；完整发现成功才替换实例；失败仅标记对应通道资源为过期；定位规则仅经用户确认变更。
 * @dependencies Prisma, authorization, Agent direct services, resource discovery
 * @index_tags resources, identity, discovery, image, systemd, applications, audit
 * @author holic512
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError, authorize, confirm, type Actor } from "../auth";
import { agentDockerRequest } from "../agent-connection";
import { db } from "../db";
import { type DockerContainer } from "../docker-contracts";
import {
  locatorForContainer,
  locatorForSystemd,
  matchResource,
  matchSystemdResource,
  parseDockerImage,
  resourceFreshnessMs,
} from "../resource-discovery";
import {
  resourceInstanceSchema,
  systemdUnitSchema,
  type ResourceLocator,
  type ResourceMethod,
  type SystemdUnit,
} from "../resource-contracts";
import { dockerConnection, executeDocker, operationSummarySelect } from "./docker";

const include = {
  node: {
    select: {
      id: true,
      name: true,
      status: true,
      lastSeenAt: true,
      connectionError: true,
    },
  },
  applications: {
    include: { application: { select: { id: true, name: true } } },
  },
} as const;

const inspectSchema = z.object({
  Id: z.string().min(1),
  Name: z.string().min(1),
  Image: z.string().optional(),
  Config: z.object({
    Image: z.string().optional(),
    Labels: z.record(z.string(), z.string()).nullable(),
  }),
  State: z.object({ Status: z.string(), ExitCode: z.number().int() }),
});

function hasScope(actor: Actor, scope: string) {
  return (
    !actor.apiKeyId ||
    !!actor.scopes?.some((item) => item === "*" || item === scope)
  );
}

export async function executeResource(
  actor: Actor,
  method: ResourceMethod,
  params: Record<string, unknown>,
) {
  if (method === "resources.list") {
    authorize(actor, "resources:read", params.nodeId as string | undefined);
    let resources = await db().resource.findMany({
      where: {
        ...(actor.apiKeyId && !actor.nodeIds?.includes("*")
          ? { nodeId: { in: actor.nodeIds ?? [] } }
          : {}),
        ...(params.nodeId ? { nodeId: params.nodeId as string } : {}),
        ...(params.type ? { type: params.type as string } : {}),
        ...(params.applicationId
          ? {
              applications: {
                some: { applicationId: params.applicationId as string },
              },
            }
          : {}),
      },
      include,
      orderBy: { createdAt: "desc" },
    });
    const canDocker = hasScope(actor, "docker:read");
    const canSystemd = hasScope(actor, "system:read");
    const channels = new Map<string, { nodeId: string; channel: "docker" | "systemd" }>();
    for (const resource of resources) {
      if (
        resource.strategy === "unconfirmed" ||
        (resource.lastAttemptedAt &&
          Date.now() - resource.lastAttemptedAt.getTime() <=
            resourceFreshnessMs)
      )
        continue;
      const channel = resource.type === "systemd" ? "systemd" : "docker";
      if (channel === "docker" && !canDocker) continue;
      if (channel === "systemd" && !canSystemd) continue;
      channels.set(`${resource.nodeId}:${channel}`, {
        nodeId: resource.nodeId,
        channel,
      });
    }
    if (channels.size) {
      await Promise.all(
        [...channels.values()].map(({ nodeId, channel }) =>
          discoverNodeChannel(actor, nodeId, channel),
        ),
      );
      resources = await db().resource.findMany({
        where: { id: { in: resources.map((item) => item.id) } },
        include,
        orderBy: { createdAt: "desc" },
      });
    }
    return resources
      .map(withFreshness)
      .filter(
        (resource) =>
          (!params.identification ||
            resource.identification === params.identification) &&
          (!params.runtimeState ||
            resource.runtimeState === params.runtimeState),
      );
  }
  if (method === "resources.systemdList") {
    const nodeId = params.nodeId as string;
    authorize(actor, "resources:read", nodeId);
    const services = await collectSystemdUnits(actor, nodeId);
    return { services };
  }
  if (
    method === "resources.preview" ||
    method === "resources.register" ||
    method === "resources.rebind"
  ) {
    const nodeId = params.nodeId as string;
    authorize(
      actor,
      method === "resources.preview" ? "resources:read" : "resources:write",
      nodeId,
    );
    if (method !== "resources.preview") confirm(params.confirmed);
    const old =
      method === "resources.rebind"
        ? await readResource(
            actor,
            params.resourceId as string,
            "resources:write",
          )
        : null;
    if (old && old.nodeId !== nodeId)
      throw new ApiError(400, "重新指定实例必须属于资源原节点");
    const preview = await previewResource(actor, params);
    if (
      old &&
      old.strategy !== "unconfirmed" &&
      (old.type === "systemd") !== (preview.locator.type === "systemd")
    )
      throw new ApiError(400, "不能跨 Docker 与 systemd 类型重新绑定资源");
    if (method === "resources.preview") return preview;
    if (preview.duplicates.length)
      throw new ApiError(
        409,
        `该逻辑资源或当前实例已登记：${preview.duplicates.map((item) => item.name).join("、")}`,
      );
    if (preview.identification !== "LOCATED")
      throw new ApiError(409, "定位规则存在冲突，请先核对候选实例");
    if (params.strategy === "label" && params.persistenceConfirmed !== true)
      throw new ApiError(
        400,
        "请确认资源标签已保存在实际 Compose、docker run 脚本或部署配置中，重建时仍会携带",
      );
    const now = new Date();
    const resourceId = old?.id ?? randomUUID();
    const data = {
      ...preview.locator,
      name: (params.name as string | undefined) ?? old!.name,
      nodeId,
      identification: preview.identification,
      runtimeState: preview.runtimeState,
      instances: preview.instances as never,
      discoveryError: null,
      lastDiscoveredAt: now,
      lastAttemptedAt: now,
      lastSeenAt: now,
    };
    try {
      return await db().$transaction(async (tx) => {
        const resource = old
          ? await tx.resource.update({
              where: { id: resourceId },
              data,
              include,
            })
          : await tx.resource.create({
              data: { id: resourceId, ...data },
              include,
            });
        await tx.auditEvent.create({
          data: auditData(actor, method, resourceId, nodeId, {
            locator: preview.locator,
            instanceIds: preview.instances.map((item) => item.id),
            persistenceConfirmed: params.persistenceConfirmed === true,
          }),
        });
        return resource;
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002")
        throw new ApiError(409, "该节点的定位规则已被登记，请使用已有资源");
      throw error;
    }
  }
  if (method === "resources.resolve")
    return resolveResource(
      actor,
      params.resourceId as string,
      (params.expectedInstanceId ?? params.expectedContainerId) as
        | string
        | undefined,
    );
  if (method === "resources.associateBatch") {
    authorize(actor, "resources:write");
    authorize(actor, "apps:write");
    const resourceIds = [...new Set(params.resourceIds as string[])];
    const applicationId = params.applicationId as string;
    const application = await db().application.findUnique({
      where: { id: applicationId },
      select: { id: true },
    });
    if (!application) throw new ApiError(404, "应用不存在");
    const resources = await db().resource.findMany({
      where: { id: { in: resourceIds } },
      select: { id: true, nodeId: true },
    });
    if (resources.length !== resourceIds.length)
      throw new ApiError(404, "部分所选资源不存在");
    for (const r of resources) {
      authorize(actor, "resources:write", r.nodeId);
      authorize(actor, "apps:write", r.nodeId);
    }
    await db().$transaction(async (tx) => {
      await tx.applicationResource.createMany({
        data: resources.map((r) => ({ applicationId, resourceId: r.id })),
        skipDuplicates: true,
      });
      await tx.auditEvent.createMany({
        data: resources.map((r) =>
          auditData(actor, "resources.associate", r.id, r.nodeId, {
            applicationId,
            batch: true,
          }),
        ),
      });
    });
    return {
      associated: resources.length,
      applicationId,
      resourceIds: resources.map((r) => r.id),
    };
  }
  const writing = [
    "resources.update",
    "resources.delete",
    "resources.associate",
    "resources.unlink",
  ].includes(method);
  const resource = await readResource(
    actor,
    params.resourceId as string,
    writing ? "resources:write" : "resources:read",
  );
  if (method === "resources.get") return withFreshness(resource);
  if (method === "resources.discover")
    return discoverResource(actor, resource.id);
  if (method === "resources.operations") {
    return db().dockerOperation.findMany({
      where: { resourceId: resource.id },
      select: operationSummarySelect,
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  }
  if (method === "resources.update") {
    return db().$transaction(async (tx) => {
      const changed = await tx.resource.update({
        where: { id: resource.id },
        data: { name: params.name as string },
        include,
      });
      await tx.auditEvent.create({
        data: auditData(actor, method, resource.id, resource.nodeId, {
          name: changed.name,
        }),
      });
      return changed;
    });
  }
  if (method === "resources.delete") {
    confirm(params.confirmed);
    const [appCount, deployCount, opCount] = await Promise.all([
      db().applicationResource.count({ where: { resourceId: resource.id } }),
      db().deployment.count({ where: { resourceId: resource.id } }),
      db().dockerOperation.count({ where: { resourceId: resource.id } }),
    ]);
    if (appCount > 0 || deployCount > 0 || opCount > 0) {
      const reasons: string[] = [];
      if (appCount > 0) reasons.push(`${appCount} 个应用关联`);
      if (deployCount > 0) reasons.push(`${deployCount} 条历史部署`);
      if (opCount > 0) reasons.push(`${opCount} 条操作审计记录`);
      throw new ApiError(
        409,
        `无法删除资源：存在 ${reasons.join("、")}，需保留身份与审计追溯`,
      );
    }
    await db().$transaction(async (tx) => {
      await tx.resource.delete({ where: { id: resource.id } });
      await tx.auditEvent.create({
        data: auditData(actor, method, resource.id, resource.nodeId, {
          name: resource.name,
          type: resource.type,
        }),
      });
    });
    return { id: resource.id };
  }
  if (method === "resources.associate" || method === "resources.unlink") {
    authorize(actor, "apps:write", resource.nodeId);
    const applicationId = params.applicationId as string;
    if (method === "resources.unlink") confirm(params.confirmed);
    const application = await db().application.findUnique({
      where: { id: applicationId },
      select: { id: true },
    });
    if (!application) throw new ApiError(404, "应用不存在");
    return db().$transaction(async (tx) => {
      if (method === "resources.associate")
        await tx.applicationResource.upsert({
          where: {
            applicationId_resourceId: {
              applicationId,
              resourceId: resource.id,
            },
          },
          update: {},
          create: { applicationId, resourceId: resource.id },
        });
      else {
        await tx.applicationResource.deleteMany({
          where: { applicationId, resourceId: resource.id },
        });
        const legacy = await tx.deployment.findMany({
          where: { applicationId, resourceId: resource.id },
          select: { id: true },
        });
        await tx.probe.deleteMany({
          where: {
            id: { in: legacy.map((item) => `deployment-health:${item.id}`) },
          },
        });
        await tx.deployment.deleteMany({
          where: { applicationId, resourceId: resource.id },
        });
      }
      await tx.auditEvent.create({
        data: auditData(actor, method, resource.id, resource.nodeId, {
          applicationId,
        }),
      });
      return tx.resource.findUniqueOrThrow({
        where: { id: resource.id },
        include,
      });
    });
  }
  throw new ApiError(400, "不支持的资源方法");
}

export async function resolveResource(
  actor: Actor,
  resourceId: string,
  expectedInstanceId?: string,
) {
  const resource = await discoverResource(actor, resourceId);
  if (resource.identification !== "LOCATED")
    throw new ApiError(
      409,
      `资源当前无法明确定位（${resource.identification}），请在资源页面核对定位规则`,
    );
  const instances = resourceInstanceSchema.array().parse(resource.instances);
  const selected = expectedInstanceId
    ? instances.find((item) => item.id === expectedInstanceId)
    : instances.length === 1
      ? instances[0]
      : undefined;
  if (!selected)
    throw new ApiError(
      409,
      expectedInstanceId
        ? "运行实例已变化，请刷新资源并重新确认当前实例"
        : "服务包含多个运行实例，请明确选择本次操作实例",
    );
  return {
    ...resource,
    containerId: selected.id,
    instanceId: selected.id,
  };
}

async function discoverNodeChannel(
  actor: Actor,
  nodeId: string,
  channel: "docker" | "systemd",
) {
  const scope = channel === "systemd" ? "system:read" : "docker:read";
  authorize(actor, scope, nodeId);
  const channelWhere =
    channel === "systemd"
      ? { nodeId, strategy: { not: "unconfirmed" }, type: "systemd" }
      : { nodeId, strategy: { not: "unconfirmed" }, type: { not: "systemd" } };
  await db().resource.updateMany({
    where: channelWhere,
    data: { lastAttemptedAt: new Date() },
  });
  try {
    const now = new Date();
    const resources = await db().resource.findMany({ where: channelWhere });
    if (!resources.length) return;
    if (channel === "systemd") {
      const units = await collectSystemdUnits(actor, nodeId);
      const updates = [];
      for (const item of resources) {
        const initial = matchSystemdResource(item as ResourceLocator, units);
        let candidateUnits = units;
        if (initial.instances.length === 1 && item.unitName) {
          const detailed = await inspectSystemdUnit(
            actor,
            nodeId,
            item.unitName,
          );
          candidateUnits = units.some((u) => u.name === detailed.name)
            ? units.map((u) => (u.name === detailed.name ? detailed : u))
            : [...units, detailed];
        }
        const matched = matchSystemdResource(
          item as ResourceLocator,
          candidateUnits,
        );
        updates.push(
          db().resource.update({
            where: { id: item.id },
            data: {
              ...matched,
              instances: matched.instances as never,
              lastDiscoveredAt: now,
              ...(matched.instances.length ? { lastSeenAt: now } : {}),
              discoveryError: null,
            },
          }),
        );
      }
      await db().$transaction(updates);
      return;
    }
    const containers = await collectContainers(actor, nodeId);
    await db().$transaction(
      resources.map((item) => {
        const matched = matchResource(item as ResourceLocator, containers);
        return db().resource.update({
          where: { id: item.id },
          data: {
            ...matched,
            instances: matched.instances as never,
            lastDiscoveredAt: now,
            ...(matched.instances.length ? { lastSeenAt: now } : {}),
            discoveryError: null,
          },
        });
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "资源采集失败";
    await db().resource.updateMany({
      where: channelWhere,
      data: { identification: "STALE", discoveryError: message },
    });
  }
}

export async function discoverResource(actor: Actor, resourceId: string) {
  const resource = await readResource(actor, resourceId, "resources:read");
  if (resource.strategy === "unconfirmed") return resource;
  await discoverNodeChannel(
    actor,
    resource.nodeId,
    resource.type === "systemd" ? "systemd" : "docker",
  );
  return db().resource.findUniqueOrThrow({
    where: { id: resource.id },
    include,
  });
}

async function previewResource(actor: Actor, params: Record<string, unknown>) {
  const nodeId = params.nodeId as string;
  const strategy = params.strategy as
    | "image"
    | "compose"
    | "label"
    | "name"
    | "systemd";
  const existing = await db().resource.findMany({
    where: {
      nodeId,
      ...(params.resourceId ? { id: { not: params.resourceId as string } } : {}),
    },
  });

  if (strategy === "systemd") {
    const requestedUnit = params.unitName as string | undefined;
    if (!requestedUnit)
      throw new ApiError(400, "请选择或填写 systemd 服务单元名称");
    const units = await collectSystemdUnits(actor, nodeId);
    const inspected = await inspectSystemdUnit(actor, nodeId, requestedUnit);
    if (inspected.loadState === "not-found")
      throw new ApiError(409, `未找到 systemd 服务单元 ${requestedUnit}`);
    const resolvedName = inspected.name || requestedUnit;
    const locator = locatorForSystemd(resolvedName);
    const mergedUnits = units.some((u) => u.name === resolvedName)
      ? units.map((u) => (u.name === resolvedName ? inspected : u))
      : [...units, inspected];
    const matched = matchSystemdResource(locator, mergedUnits);
    if (!matched.instances.length)
      throw new ApiError(409, `未找到 systemd 服务单元 ${resolvedName}`);
    const duplicates = existing
      .filter(
        (item) =>
          item.locatorKey === locator.locatorKey ||
          (item.type === "systemd" && item.unitName === locator.unitName) ||
          (item.strategy === "unconfirmed" &&
            item.type === "systemd" &&
            (item.metadata as { legacyTarget?: string }).legacyTarget ===
              locator.unitName),
      )
      .map(({ id, name }) => ({ id, name }));
    return {
      locator,
      selected: matched.instances[0],
      instances: matched.instances,
      identification: matched.identification,
      runtimeState: matched.runtimeState,
      duplicates,
    };
  }

  if (!params.containerId)
    throw new ApiError(400, "请选择当前容器实例");
  const containers = await collectContainers(actor, nodeId);
  const selected = containers.find((item) => item.id === params.containerId);
  if (!selected)
    throw new ApiError(409, "选中的完整容器 ID 已不存在，请刷新容器列表");

  const parsedImage = parseDockerImage(selected.image);
  const requestedTag =
    params.imageTag === undefined || params.imageTag === null
      ? null
      : String(params.imageTag).trim() || null;

  const locator = locatorForContainer(strategy, selected, {
    imageTag: strategy === "image" ? requestedTag : undefined,
  });

  if (
    locator.strategy === "image" &&
    (!locator.imageName || locator.imageName.startsWith("sha256:"))
  )
    throw new ApiError(
      400,
      "该容器当前镜像缺少可用的镜像仓库名称，无法使用镜像匹配策略；请改用固定容器名或资源标签",
    );
  if (locator.strategy === "compose" && (!locator.project || !locator.service))
    throw new ApiError(400, "该容器缺少明确的 Compose 项目或服务标签");
  if (locator.strategy === "label" && !locator.labelValue)
    throw new ApiError(
      400,
      "容器尚未携带 pipkerops.resource-id；请先审查并保存部署配置，再自行重建或选择镜像/固定名称定位",
    );

  for (const key of [
    "project",
    "service",
    "containerName",
    "labelValue",
  ] as const)
    if (params[key] !== undefined && params[key] !== locator[key])
      throw new ApiError(409, "定位规则与当前实例不一致，请刷新后重新核对");

  if (strategy === "image") {
    if (
      params.imageName !== undefined &&
      parseDockerImage(String(params.imageName)).imageName !== locator.imageName
    )
      throw new ApiError(409, "镜像名称与当前选中容器不一致，请刷新后重新核对");
    if (requestedTag !== null && requestedTag !== parsedImage.imageTag)
      throw new ApiError(409, "指定的镜像 Tag 与当前选中容器不一致，请刷新后重新核对");
  }

  const matched = matchResource(locator, containers);
  const candidates = new Set(matched.instances.map((item) => item.id));
  const duplicates = existing
    .filter(
      (item) =>
        item.locatorKey === locator.locatorKey ||
        (item.type !== "systemd" &&
          matchResource(item as ResourceLocator, containers).instances.some(
            (instance) => candidates.has(instance.id),
          )) ||
        (item.strategy === "unconfirmed" &&
          item.type !== "systemd" &&
          matched.instances.some((instance) => {
            const legacy = (item.metadata as { legacyTarget?: string })
              .legacyTarget;
            return (
              legacy === instance.id ||
              legacy === instance.name ||
              legacy === `/${instance.name}`
            );
          })),
    )
    .map(({ id, name }) => ({ id, name }));
  return {
    locator,
    selected,
    instances: matched.instances,
    identification: matched.identification,
    runtimeState: matched.runtimeState,
    duplicates,
  };
}

async function collectContainers(
  actor: Actor,
  nodeId: string,
): Promise<DockerContainer[]> {
  const listed = (await executeDocker(actor, "docker.list", { nodeId })) as {
    containers: DockerContainer[];
  };
  const containers: DockerContainer[] = [];
  // Agent queries share four execution slots with operations; inspect sequentially.
  for (const container of listed.containers) {
    const inspected = (await executeDocker(actor, "docker.inspect", {
      nodeId,
      id: container.id,
    })) as { containers: unknown[] };
    if (inspected.containers.length !== 1)
      throw new ApiError(502, "容器发现不完整：inspect 未返回唯一实例");
    const detail = inspectSchema.parse(inspected.containers[0]);
    if (detail.Id !== container.id)
      throw new ApiError(502, "容器发现身份不一致");
    const resolvedImage =
      (detail.Config.Image && !detail.Config.Image.startsWith("sha256:")
        ? detail.Config.Image
        : undefined) ??
      (detail.Image && !detail.Image.startsWith("sha256:")
        ? detail.Image
        : undefined) ??
      container.image;
    containers.push({
      ...container,
      image: resolvedImage,
      name: detail.Name.replace(/^\//, ""),
      labels: detail.Config.Labels ?? {},
      state: detail.State.Status,
      exitCode: detail.State.ExitCode,
    });
  }
  return containers;
}

export async function collectSystemdUnits(
  actor: Actor,
  nodeId: string,
): Promise<SystemdUnit[]> {
  authorize(actor, "system:read", nodeId);
  const bundle = await dockerConnection(nodeId);
  const raw = await agentDockerRequest(bundle, "/v1/systemd/query", {
    method: "systemd.list",
    params: {},
  });
  return z.object({ services: z.array(systemdUnitSchema) }).parse(raw).services;
}

export async function inspectSystemdUnit(
  actor: Actor,
  nodeId: string,
  unitName: string,
): Promise<SystemdUnit> {
  authorize(actor, "system:read", nodeId);
  const bundle = await dockerConnection(nodeId);
  const raw = await agentDockerRequest(bundle, "/v1/systemd/query", {
    method: "systemd.inspect",
    params: { name: unitName },
  });
  return z.object({ unit: systemdUnitSchema }).parse(raw).unit;
}

export async function readSystemdLogs(
  actor: Actor,
  nodeId: string,
  unitName: string,
  tail: number,
) {
  authorize(actor, "system:read", nodeId);
  const bundle = await dockerConnection(nodeId);
  const raw = await agentDockerRequest(bundle, "/v1/systemd/query", {
    method: "systemd.logs",
    params: { name: unitName, tail },
  });
  return z
    .object({ output: z.string(), truncated: z.boolean() })
    .parse(raw);
}

async function readResource(actor: Actor, resourceId: string, scope: string) {
  authorize(actor, scope);
  const resource = await db().resource.findUnique({
    where: { id: resourceId },
    include,
  });
  if (!resource) throw new ApiError(404, "资源不存在");
  authorize(actor, scope, resource.nodeId);
  return resource;
}

function withFreshness<
  T extends {
    identification: string;
    lastDiscoveredAt: Date | null;
    node: {
      status: string;
      lastSeenAt: Date | null;
      connectionError: string | null;
    };
  },
>(resource: T) {
  return resource.identification !== "UNCONFIRMED" &&
    resource.identification !== "STALE" &&
    (!resource.lastDiscoveredAt ||
      Date.now() - resource.lastDiscoveredAt.getTime() > resourceFreshnessMs ||
      resource.node.status !== "APPROVED" ||
      !!resource.node.connectionError ||
      !resource.node.lastSeenAt ||
      Date.now() - resource.node.lastSeenAt.getTime() > resourceFreshnessMs)
    ? { ...resource, identification: "STALE" }
    : resource;
}

function auditData(
  actor: Actor,
  action: string,
  resourceId: string,
  nodeId: string,
  detail: object,
) {
  return {
    actorId: actor.userId,
    apiKeyId: actor.apiKeyId,
    action,
    resourceType: "Resource",
    resourceId,
    nodeId,
    detail: detail as never,
  };
}
