/**
 * @file contracts.ts
 * @project PipkerOps
 * @module business-contracts
 * @description Web/MCP 共享业务与节点分类方法的输入校验，以及核心方法的JSON输出契约。
 * @logic 方法参数只维护一份；Key限定已知scope，任务公开对应payload，Docker 直连公开独立读写与日志契约，执行校验权限与目标资源。
 * @dependencies Zod, task specifications
 * @index_tags api, mcp, validation, contracts
 * @author holic512
 */
import { z } from "zod";
import { monitoringAlertMetrics } from "../monitoring-alerts";
import { taskInput, taskSpecs } from "./tasks";
import { connectionBundle } from "../agent-connection";
import {
  resourceMethodSchemas,
  resourceOutputSchemas,
} from "../resource-contracts";
import {
  dockerMethodSchemas,
  dockerReadMethods,
  dockerResultSchemas,
  dockerOperationSchema,
} from "../docker-contracts";
const label = z.string().trim().min(1).max(120);
const nodeLabels = z.array(label).max(50);
const id = z.string().min(1).max(100);
const object = z.record(z.string(), z.unknown());
const confirmation = z
  .boolean()
  .optional()
  .describe("危险操作须操作者明确确认后传true；许可仍由服务端验证");
export const httpProbeConfig = z.object({
  method: z
    .enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
    .default("GET"),
  headers: z.record(z.string(), z.string().max(8192)).default({}),
  body: z.string().max(131072).optional(),
  expectedStatus: z.number().int().min(100).max(599).optional(),
});
export const METHODS = [
  ...(Object.keys(
    resourceMethodSchemas,
  ) as (keyof typeof resourceMethodSchemas)[]),
  ...(Object.keys(dockerMethodSchemas) as (keyof typeof dockerMethodSchemas)[]),
  "overview",
  "nodes.list",
  "nodes.get",
  "nodes.summary",
  "nodes.monitoring",
  "nodes.snapshot",
  "nodes.test",
  "nodes.import",
  "nodes.deployment",
  "updates.releases",
  "updates.preview",
  "updates.create",
  "nodes.revoke",
  "nodes.metrics",
  "nodes.history",
  "nodes.events.list",
  "nodes.processWatches.list",
  "nodes.processWatches.save",
  "nodes.processWatches.delete",
  "nodes.update",
  "nodes.move",
  "nodeFolders.list",
  "nodeFolders.save",
  "nodeFolders.delete",
  "applications.list",
  "applications.save",
  "applications.delete",
  "deployments.save",
  "deployments.delete",
  "dependencies.save",
  "dependencies.delete",
  "probes.list",
  "probes.save",
  "probes.run",
  "probes.history",
  "probes.delete",
  "topology",
  "tasks.list",
  "tasks.get",
  "tasks.create",
  "tasks.cancel",
  "sites.list",
  "sites.save",
  "sites.apply",
  "sites.certificate",
  "sites.acme",
  "sites.https",
  "sites.renew",
  "sites.delete",
  "actions.list",
  "actions.save",
  "actions.run",
  "actions.delete",
  "schedules.list",
  "schedules.save",
  "schedules.delete",
  "alerts.list",
  "alerts.save",
  "alerts.delete",
  "notifications.list",
  "notifications.read",
  "keys.list",
  "keys.create",
  "keys.revoke",
  "audit.list",
  "backups.list",
  "backups.create",
  "backups.delete",
  "terminal.ticket",
  "users.me",
] as const;
export type Method = (typeof METHODS)[number];
export const mutation = (method: string) =>
  ![
    "resources.preview",
    "resources.resolve",
    "resources.logs",
    "resources.operations",
    "resources.systemdList",
  ].includes(method) &&
  !dockerReadMethods.includes(method) &&
  ![
    "overview",
    "topology",
    "nodes.summary",
    "nodes.snapshot",
    "nodes.monitoring",
    "updates.preview",
  ].includes(method) &&
  !method.endsWith(".list") &&
  !method.endsWith(".get") &&
  !method.endsWith(".history") &&
  !method.endsWith(".metrics") &&
  method !== "users.me";
export const methodSchemas = {
  ...resourceMethodSchemas,
  ...dockerMethodSchemas,
  overview: z.object({}),
  "nodes.monitoring": z.object({}),
  "nodes.list": z.object({}),
  "nodes.get": z.object({ nodeId: id }),
  "nodes.summary": z.object({}),
  "nodes.snapshot": z.object({
    nodeId: id,
    category: z
      .enum(["fast", "disks", "details", "static", "legacy"])
      .optional(),
  }),
  "nodes.deployment": z.object({
    nodeId: id,
    deployRoot: z.string().startsWith("/").max(4096),
    component: z.enum(["agent", "ops", "scripts"]),
    confirmed: confirmation,
  }),
  "nodes.test": z.object({ connection: connectionBundle }),
  "nodes.import": z.object({
    id: id.optional(),
    name: label.optional(),
    folderId: id.nullable().optional(),
    labels: nodeLabels.optional(),
    connection: connectionBundle,
    confirmed: confirmation,
  }),
  "updates.releases": z.object({}),
  "updates.preview": z.object({
    releaseTag: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  }),
  "updates.create": z.object({
    nodeId: id,
    component: z.enum(["agent", "ops", "scripts"]),
    releaseTag: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
    deployRoot: z.string().startsWith("/").max(4096),
    confirmed: confirmation,
    idempotencyKey: z.string().min(8).max(200),
  }),
  "nodes.revoke": z.object({ id, confirmed: confirmation }),
  "nodes.metrics": z.object({
    nodeId: id,
    hours: z.number().min(1).max(8760).default(24),
  }),
  "nodes.history": z.object({
    nodeId: id,
    kind: z.enum([
      "disk",
      "network",
      "io",
      "metric",
      "process",
      "container",
      "service",
      "diagnostics",
    ]),
    metric: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9.]{0,79}$/)
      .optional(),
    hours: z.number().min(1).max(8760).default(1),
    device: z.string().min(1).max(200).optional(),
    objectIds: z.array(z.string().min(1).max(300)).max(5).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  }),
  "nodes.events.list": z.object({
    nodeId: id,
    kind: z.enum(["process", "container", "service", "diagnostics"]),
    objectId: z.string().min(1).max(300).optional(),
    hours: z.number().min(1).max(720).default(1),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    cursor: z
      .object({
        recordedAt: z.iso.datetime({ offset: true }),
        id: z.string().max(100),
      })
      .optional(),
  }),
  "nodes.processWatches.list": z.object({ nodeId: id }),
  "nodes.processWatches.save": z.object({
    nodeId: id,
    bootId: z.string().min(1).max(100),
    pid: z.number().int().positive(),
    startTicks: z.string().regex(/^[0-9]{1,30}$/),
  }),
  "nodes.processWatches.delete": z.object({
    nodeId: id,
    objectId: z.string().min(1).max(300),
  }),
  "nodes.update": z.object({
    id,
    name: label,
    labels: nodeLabels.default([]),
    folderId: id.nullable().optional(),
  }),
  "nodes.move": z.object({
    nodeIds: z.array(id).min(1).max(100),
    folderId: id.nullable(),
  }),
  "nodeFolders.list": z.object({}),
  "nodeFolders.save": z.object({
    id: id.optional(),
    name: label,
    parentId: id.nullable().optional(),
  }),
  "nodeFolders.delete": z.object({ id, confirmed: confirmation }),
  "applications.list": z.object({}),
  "applications.save": z.object({
    id: id.optional(),
    name: label,
    description: z.string().max(2000).optional(),
    labels: z.array(label).max(20).default([]),
    businessData: object.default({}),
  }),
  "applications.delete": z.object({ id, confirmed: confirmation }),
  "deployments.save": z.object({
    id: id.optional(),
    applicationId: id,
    nodeId: id,
    name: label,
    type: z.enum([
      "docker",
      "compose",
      "systemd",
      "process",
      "database",
      "nginx",
    ]),
    target: z.string().min(1).max(500),
    healthUrl: z.url().nullable().optional(),
    metadata: object.default({}),
  }),
  "deployments.delete": z.object({ id, confirmed: confirmation }),
  "dependencies.save": z.object({
    fromApplicationId: id,
    toApplicationId: id,
    type: label.default("depends_on"),
    description: z.string().max(500).optional(),
  }),
  "dependencies.delete": z.object({ id, confirmed: confirmation }),
  "probes.list": z.object({}),
  "probes.save": z
    .object({
      id: id.optional(),
      name: label,
      type: z.enum(["HTTP", "TCP"]),
      target: z.string().min(1).max(2048),
      sourceNodeId: id.nullable().optional(),
      applicationId: id.nullable().optional(),
      intervalSeconds: z.number().int().min(10).max(86400).default(60),
      timeoutMs: z.number().int().min(100).max(30000).default(5000),
      failureThreshold: z.number().int().min(1).max(100).default(3),
      enabled: z.boolean().default(true),
      config: httpProbeConfig.default({ method: "GET", headers: {} }),
      mapping: z.record(z.string(), z.string()).default({}),
    })
    .extend({ confirmed: confirmation }),
  "probes.run": z.object({ id, confirmed: confirmation }),
  "probes.history": z.object({ id }),
  "probes.delete": z.object({ id, confirmed: confirmation }),
  topology: z.object({}),
  "tasks.list": z.object({ scheduleId: id.optional() }),
  "tasks.get": z.object({ id }),
  "tasks.create": taskInput,
  "tasks.cancel": z.object({ id, confirmed: confirmation }),
  "sites.list": z.object({}),
  "sites.save": z.object({
    id: id.optional(),
    name: label,
    nodeId: id,
    domain: z
      .string()
      .regex(/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/),
    upstream: z.url(),
    config: z.string().max(131072).default(""),
  }),
  "sites.apply": z.object({ id, confirmed: confirmation }),
  "sites.certificate": z.object({ id, staging: z.boolean().default(false) }),
  "sites.acme": z.object({
    id,
    email: z.email().max(200),
    staging: z.boolean().default(false),
    confirmed: confirmation,
  }),
  "sites.https": z.object({
    id,
    autoRenew: z.boolean().default(true),
    confirmed: confirmation,
  }),
  "sites.renew": z.object({
    id,
    staging: z.boolean().default(false),
    confirmed: confirmation,
  }),
  "sites.delete": z.object({ id, confirmed: confirmation }),
  "actions.list": z.object({}),
  "actions.save": z
    .object({
      id: id.optional(),
      name: label,
      type: z.enum(["shell.exec", "docker.action", "HTTP", "URL"]),
      description: z.string().max(1000).optional(),
      config: object,
      parameters: z
        .array(
          z.object({
            name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            label: label,
            required: z.boolean().default(true),
          }),
        )
        .max(20)
        .default([]),
      nodeIds: z.array(id).max(100).default([]),
    })
    .extend({ confirmed: confirmation }),
  "actions.run": z.object({
    id,
    idempotencyKey: taskInput.shape.idempotencyKey,
    nodeId: id.optional(),
    values: z.record(z.string(), z.string().max(4000)).default({}),
    confirmed: confirmation,
  }),
  "actions.delete": z.object({ id, confirmed: confirmation }),
  "schedules.list": z.object({}),
  "schedules.save": z.object({
    id: id.optional(),
    enabled: z.boolean().default(true),
    name: label,
    cron: z.string().max(100),
    timezone: z.string().max(80).default("Asia/Shanghai"),
    taskType: z.string(),
    nodeId: id.optional(),
    payload: object.default({}),
    confirmed: z.boolean().optional(),
  }),
  "schedules.delete": z.object({ id, confirmed: confirmation }),
  "alerts.list": z.object({}),
  "alerts.save": z.object({
    id: id.optional(),
    enabled: z.boolean().default(true),
    name: label,
    nodeId: id.optional(),
    probeId: id.optional(),
    metric: z.enum([
      "cpuPercent",
      "memoryPercent",
      "offline",
      "probeFailure",
      ...monitoringAlertMetrics,
    ]),
    operator: z.enum(["gt", "lt"]).default("gt"),
    threshold: z.number().finite(),
    durationSeconds: z.number().int().min(0).max(86400).default(60),
    webhookUrl: z
      .url()
      .refine((v) => v.startsWith("https://"))
      .optional(),
  }),
  "alerts.delete": z.object({ id, confirmed: confirmation }),
  "notifications.list": z.object({}),
  "notifications.read": z.object({ id }),
  "keys.list": z.object({}),
  "keys.create": z
    .object({
      name: label,
      scopes: z
        .array(
          z.enum(
            [
              "*",
              "nodes:read",
              "nodes:write",
              "nodes:approve",
              "apps:read",
              "apps:write",
              "resources:read",
              "resources:write",
              "probes:read",
              "probes:write",
              "docker:read",
              "docker:write",
              "files:read",
              "files:write",
              "system:read",
              "system:write",
              "sites:read",
              "sites:write",
              "actions:read",
              "actions:write",
              "schedules:read",
              "schedules:write",
              "alerts:read",
              "alerts:write",
              "tasks:read",
              "tasks:write",
              "terminal:write",
              "keys:write",
              "admin:write",
            ],
            { error: "工具权限不受支持，请检查 scope 名称" },
          ),
        )
        .min(1)
        .max(50)
        .describe("工具scope列表；*表示全部工具，仍受节点范围与高危许可限制"),
      nodeIds: z.array(id).max(100).default([]),
      allowDangerous: z.boolean().default(false),
      days: z.number().int().min(1).max(365).default(30),
    })
    .extend({ confirmed: confirmation }),
  "keys.revoke": z.object({ id, confirmed: confirmation }),
  "audit.list": z.object({}),
  "backups.list": z.object({}),
  "backups.create": z.object({
    confirmed: confirmation,
    idempotencyKey: z.string().min(8).max(200),
  }),
  "backups.delete": z.object({ id: z.uuid(), confirmed: confirmation }),
  "terminal.ticket": z.object({
    resourceId: z.uuid().optional(),
    nodeId: id,
    containerId: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
      .optional(),
    confirmed: confirmation,
  }),
  "users.me": z.object({}),
} satisfies Record<Method, z.ZodObject>;

const taskVariants = Object.entries(taskSpecs).map(([type, spec]) =>
  taskInput.extend({ type: z.literal(type), payload: spec.schema }),
);
export const mcpTaskInput = z.discriminatedUnion(
  "type",
  taskVariants as [
    (typeof taskVariants)[number],
    ...(typeof taskVariants)[number][],
  ],
);

const wireDate = z.iso.datetime();
const wireTask = z
  .object({
    id,
    type: z.string(),
    nodeId: z.string().nullable(),
    scheduleId: id.nullable().optional(),
    status: z.enum([
      "QUEUED",
      "DISPATCHED",
      "RUNNING",
      "SUCCEEDED",
      "FAILED",
      "CANCELLED",
      "UNKNOWN",
    ]),
    source: z.enum(["WEB", "MCP", "CRON", "SYSTEM"]),
    payload: object,
    result: object,
    output: z.string().nullable(),
    error: z.string().nullable(),
    idempotent: z.boolean(),
    attempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
    createdAt: wireDate,
    startedAt: wireDate.nullable(),
    finishedAt: wireDate.nullable(),
    logs: z
      .array(
        z
          .object({
            sequence: z.number().int().nonnegative(),
            stream: z.string(),
            message: z.string(),
            createdAt: wireDate,
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();
const wireNode = z
  .object({
    id,
    name: z.string(),
    folderId: id.nullable(),
    labels: z.array(z.string()),
    hostname: z.string().nullable(),
    status: z.enum(["PENDING", "APPROVED", "REJECTED", "REVOKED"]),
    connected: z.boolean(),
    lastSeenAt: wireDate.nullable(),
    metrics: z.array(
      z
        .object({
          recordedAt: wireDate,
          cpuPercent: z.number().nullable(),
          memoryPercent: z.number().nullable(),
          payload: object,
        })
        .passthrough(),
    ),
  })
  .passthrough();
const wireApplication = z
  .object({
    id,
    name: z.string(),
    description: z.string().nullable(),
    labels: z.array(z.string()),
    businessData: object,
    deployments: z.array(
      z
        .object({
          id,
          applicationId: id,
          nodeId: id,
          name: z.string(),
          type: z.string(),
          target: z.string(),
          status: z.string(),
        })
        .passthrough(),
    ),
    probes: z.array(
      z
        .object({
          id,
          name: z.string(),
          status: z.string(),
          enabled: z.boolean(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const wireMetricValues = z.object({
  sampleCount: z.number().int().positive(),
  cpuMax: z.number().nullable(),
  memoryMax: z.number().nullable(),
});
const wireMetricHistory = z.discriminatedUnion("resolution", [
  z.object({
    resolution: z.literal("raw"),
    bucketSeconds: z.number().int().positive(),
    samples: z
      .array(
        wireMetricValues.extend({
          recordedAt: wireDate,
          cpuPercent: z.number().nullable(),
          memoryPercent: z.number().nullable(),
        }),
      )
      .max(1440),
  }),
  z.object({
    resolution: z.literal("hour"),
    bucketSeconds: z.literal(3600),
    samples: z
      .array(
        wireMetricValues.extend({
          bucketAt: wireDate,
          cpuAvg: z.number().nullable(),
          memoryAvg: z.number().nullable(),
        }),
      )
      .max(8761),
  }),
]);
const wireDeviceHistory = z.object({
  unit: z.enum(["%", "B/s", "B", "pps", "/s", "ms", "IOPS", ""]),
  bucketSeconds: z.number().int().positive(),
  devices: z.array(z.string()),
  device: z.string().nullable(),
  series: z.array(
    z.object({
      name: z.string(),
      points: z.array(
        z.object({
          recordedAt: z.iso.datetime({ offset: true }),
          value: z.number().nullable(),
        }),
      ),
    }),
  ),
});

/** Wire contracts after the shared business result's normal JSON serialization. */
export const methodOutputSchemas: Partial<Record<Method, z.ZodObject>> = {
  "updates.preview": z.object({
    data: z.object({
      tag: z.string(),
      name: z.string(),
      versions: z.object({
        ops: z.string(),
        agent: z.string(),
        scripts: z.string(),
      }),
      artifacts: z.array(z.string()),
    }),
  }),
  ...resourceOutputSchemas,
  ...Object.fromEntries(
    Object.entries(dockerResultSchemas).map(([method, schema]) => [
      method,
      z.object({ data: schema }),
    ]),
  ),
  "docker.action": z.object({ data: dockerOperationSchema }),
  "docker.pull": z.object({ data: dockerOperationSchema }),
  "compose.deploy": z.object({ data: dockerOperationSchema }),
  "docker.operations.get": z.object({ data: dockerOperationSchema }),
  "docker.operations.list": z.object({
    data: z.array(
      dockerOperationSchema.omit({
        output: true,
        error: true,
        result: true,
        logs: true,
      }),
    ),
  }),
  "nodes.list": z.object({ data: z.array(wireNode) }),
  "nodes.get": z.object({ data: wireNode }),
  "nodes.summary": z.object({ data: z.array(wireNode) }),
  "nodes.monitoring": z.object({
    data: z.array(
      z.object({
        id,
        name: z.string(),
        labels: z.array(z.string()),
        connected: z.boolean(),
        lastSampleAt: z.iso.datetime({ offset: true }).nullable(),
        longMissing: z.boolean(),
        cpuPercent: z.number().min(0).max(100).nullable(),
        memoryPercent: z.number().min(0).max(100).nullable(),
        observations: z.record(
          z.string(),
          z.object({
            value: z.number().finite().nullable(),
            complete: z.boolean(),
            context: z.string(),
          }),
        ),
        reasons: z.array(z.string()),
      }),
    ),
  }),
  "nodes.snapshot": z.object({
    data: z.object({
      nodeId: id,
      connected: z.boolean(),
      categories: z.array(object),
      payload: object,
      legacy: z.boolean(),
    }),
  }),
  "nodeFolders.list": z.object({
    data: z.array(
      z.object({
        id,
        name: z.string(),
        parentId: id.nullable(),
        createdAt: wireDate,
        updatedAt: wireDate,
      }),
    ),
  }),
  "nodes.metrics": z.object({ data: wireMetricHistory }),
  "nodes.history": z.object({
    data: z.union([
      wireDeviceHistory,
      z.object({
        kind: z.enum(["process", "container", "service", "diagnostics"]),
        metric: z.string(),
        unit: z.string(),
        bucketSeconds: z.number().positive(),
        resolution: z.enum(["raw", "aggregate"]),
        from: wireDate,
        to: wireDate,
        coverage: z.string(),
        reason: z.string(),
        objects: z.array(object),
        objectIds: z.array(z.string()).max(5),
        retention: z.object({
          rawDays: z.literal(7),
          aggregateDays: z.literal(30),
          eventDays: z.literal(30),
        }),
        series: z
          .array(
            z.object({
              objectId: z.string(),
              identity: object,
              name: z.string(),
              points: z
                .array(
                  z.object({
                    recordedAt: wireDate,
                    value: z.number().nullable(),
                    mean: z.number().nullable(),
                    maximum: z.number().nullable(),
                    validCount: z.number().int(),
                    gapCount: z.number().int(),
                    bootId: z.string().nullable(),
                  }),
                )
                .max(1440),
            }),
          )
          .max(5),
      }),
    ]),
  }),
  "nodes.events.list": z.object({
    data: z.object({
      events: z.array(object).max(100),
      nextCursor: z.object({ recordedAt: wireDate, id: z.string() }).nullable(),
      from: wireDate,
      to: wireDate,
      semantics: z.string(),
    }),
  }),
  "nodes.processWatches.list": z.object({
    data: z.object({
      revision: z.number().int(),
      ackRevision: z.number().int(),
      ackedAt: wireDate.nullable(),
      watches: z.array(object).max(20),
    }),
  }),
  "nodes.processWatches.save": z.object({
    data: z.object({
      revision: z.number().int(),
      ackRevision: z.number().int(),
      ackedAt: wireDate.nullable(),
      watches: z.array(object).max(20),
    }),
  }),
  "nodes.processWatches.delete": z.object({
    data: z.object({
      revision: z.number().int(),
      ackRevision: z.number().int(),
      ackedAt: wireDate.nullable(),
      watches: z.array(object).max(20),
    }),
  }),
  "applications.list": z.object({ data: z.array(wireApplication) }),
  "tasks.create": z.object({ data: wireTask }),
  "tasks.get": z.object({
    data: wireTask.extend({ logs: wireTask.shape.logs.unwrap() }),
  }),
  "tasks.list": z.object({ data: z.array(wireTask) }),
};
