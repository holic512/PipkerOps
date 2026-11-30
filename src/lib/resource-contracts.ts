/**
 * @file resource-contracts.ts
 * @project PipkerOps
 * @module stable-resource-contracts
 * @description 持久资源登记、定位、共享关联及实例解析的 Web/MCP 契约。
 * @logic 平台身份与运行实例分离；支持 Docker（镜像/Compose/标签/名称）与 systemd 服务单元的严格定位规则。
 * @dependencies Zod, Docker contracts
 * @index_tags resources, identity, contracts, discovery, systemd
 * @author holic512
 */
import { z } from "zod";
import {
  dockerContainerSchema,
  dockerOperationSchema,
} from "./docker-contracts";

const resourceId = z.uuid();
const nodeId = z.string().min(1).max(100);
const applicationId = z.string().min(1).max(100);
const containerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const unitNamePattern = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,199}$/;
const unitName = z.string().regex(unitNamePattern);
const instanceId = z.string().regex(unitNamePattern);
const name = z.string().trim().min(1).max(100);
const reference = z.object({ resourceId });

export const systemdUnitSchema = z.object({
  name: z.string(),
  loadState: z.string(),
  activeState: z.string(),
  subState: z.string(),
  unitFileState: z.string().default(""),
  description: z.string().default(""),
  mainPid: z.number().int().optional(),
  exitCode: z.number().int().optional(),
  result: z.string().optional(),
  fragmentPath: z.string().optional(),
});
export type SystemdUnit = z.infer<typeof systemdUnitSchema>;

export const systemdInstanceSchema = systemdUnitSchema.extend({
  kind: z.literal("systemd"),
  id: z.string(),
  state: z.string(),
});
export type SystemdInstance = z.infer<typeof systemdInstanceSchema>;

export const resourceInstanceSchema = z.union([
  systemdInstanceSchema,
  dockerContainerSchema,
]);
export type ResourceInstance = z.infer<typeof resourceInstanceSchema>;

export function isSystemdInstance(
  instance: ResourceInstance,
): instance is SystemdInstance {
  return "kind" in instance && instance.kind === "systemd";
}

const locator = z.object({
  nodeId,
  containerId: containerId.optional(),
  strategy: z.enum(["image", "compose", "label", "name", "systemd"]),
  project: z.string().min(1).max(200).optional(),
  service: z.string().min(1).max(200).optional(),
  containerName: z.string().min(1).max(128).optional(),
  labelValue: z.string().min(1).max(200).optional(),
  imageName: z.string().min(1).max(255).optional(),
  imageTag: z.string().min(1).max(128).nullable().optional(),
  unitName: unitName.optional(),
});

export const resourceMethodSchemas = {
  "resources.list": z.object({
    nodeId: nodeId.optional(),
    type: z.string().optional(),
    identification: z
      .enum(["LOCATED", "MISSING", "CONFLICT", "STALE", "UNCONFIRMED"])
      .optional(),
    runtimeState: z.string().optional(),
    applicationId: applicationId.optional(),
  }),
  "resources.get": reference,
  "resources.discover": reference,
  "resources.resolve": reference.extend({
    expectedContainerId: containerId.optional(),
    expectedInstanceId: instanceId.optional(),
  }),
  "resources.logs": reference.extend({
    expectedContainerId: containerId.optional(),
    expectedInstanceId: instanceId.optional(),
    tail: z.number().int().min(1).max(2000).default(200),
  }),
  "resources.action": reference.extend({
    expectedContainerId: containerId.optional(),
    expectedInstanceId: instanceId.optional(),
    action: z.enum([
      "start",
      "stop",
      "restart",
      "remove",
      "reload",
      "enable",
      "disable",
    ]),
    confirmed: z.boolean().optional(),
    idempotencyKey: z.string().min(8).max(200),
  }),
  "resources.preview": locator.extend({ resourceId: resourceId.optional() }),
  "resources.register": locator.extend({
    name,
    confirmed: z.literal(true),
    persistenceConfirmed: z.boolean().optional(),
  }),
  "resources.rebind": locator.extend({
    resourceId,
    name: name.optional(),
    confirmed: z.literal(true),
    persistenceConfirmed: z.boolean().optional(),
  }),
  "resources.update": reference.extend({ name }),
  "resources.delete": reference.extend({ confirmed: z.literal(true) }),
  "resources.operations": reference,
  "resources.associate": reference.extend({ applicationId }),
  "resources.associateBatch": z.object({
    resourceIds: z.array(resourceId).min(1).max(100),
    applicationId,
  }),
  "resources.unlink": reference.extend({
    applicationId,
    confirmed: z.literal(true),
  }),
  "resources.systemdList": z.object({ nodeId }),
};
export type ResourceMethod = keyof typeof resourceMethodSchemas;
export type ResourceStrategy =
  | "image"
  | "compose"
  | "label"
  | "name"
  | "systemd"
  | "unconfirmed";
export type ResourceLocator = {
  strategy: ResourceStrategy;
  type: string;
  locatorKey: string | null;
  project: string | null;
  service: string | null;
  containerName: string | null;
  labelValue: string | null;
  imageName: string | null;
  imageTag: string | null;
  unitName: string | null;
};

const locatorSchema = z.object({
  strategy: z.string(),
  type: z.string(),
  locatorKey: z.string().nullable(),
  project: z.string().nullable(),
  service: z.string().nullable(),
  containerName: z.string().nullable(),
  labelValue: z.string().nullable(),
  imageName: z.string().nullable(),
  imageTag: z.string().nullable(),
  unitName: z.string().nullable(),
});

export const resourceSchema = z.object({
  id: resourceId,
  nodeId,
  name: z.string(),
  type: z.string(),
  strategy: z.string(),
  locatorKey: z.string().nullable(),
  project: z.string().nullable(),
  service: z.string().nullable(),
  containerName: z.string().nullable(),
  labelValue: z.string().nullable(),
  imageName: z.string().nullable(),
  imageTag: z.string().nullable(),
  unitName: z.string().nullable(),
  identification: z.string(),
  runtimeState: z.string(),
  instances: z.array(resourceInstanceSchema),
  metadata: z.record(z.string(), z.unknown()),
  discoveryError: z.string().nullable(),
  lastDiscoveredAt: z.string().nullable(),
  lastAttemptedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  node: z.object({ id: z.string(), name: z.string() }),
  applications: z.array(
    z.object({
      applicationId,
      application: z.object({ id: z.string(), name: z.string() }),
    }),
  ),
});
export type ResourceData = z.infer<typeof resourceSchema>;

const previewSchema = z.object({
  locator: locatorSchema,
  selected: resourceInstanceSchema,
  instances: z.array(resourceInstanceSchema),
  identification: z.string(),
  runtimeState: z.string(),
  duplicates: z.array(z.object({ id: resourceId, name: z.string() })),
});

const operationSummarySchema = dockerOperationSchema.omit({
  output: true,
  error: true,
  result: true,
  logs: true,
});

export const resourceOutputSchemas = {
  "resources.list": z.object({ data: z.array(resourceSchema) }),
  "resources.get": z.object({ data: resourceSchema }),
  "resources.discover": z.object({ data: resourceSchema }),
  "resources.resolve": z.object({
    data: resourceSchema.extend({
      containerId: z.string(),
      instanceId: z.string(),
    }),
  }),
  "resources.preview": z.object({ data: previewSchema }),
  "resources.logs": z.object({
    data: z.object({ output: z.string(), truncated: z.boolean() }),
  }),
  "resources.action": z.object({ data: z.record(z.string(), z.unknown()) }),
  "resources.register": z.object({ data: resourceSchema }),
  "resources.rebind": z.object({ data: resourceSchema }),
  "resources.update": z.object({ data: resourceSchema }),
  "resources.delete": z.object({ data: z.object({ id: resourceId }) }),
  "resources.operations": z.object({ data: z.array(operationSummarySchema) }),
  "resources.associate": z.object({ data: resourceSchema }),
  "resources.associateBatch": z.object({
    data: z.object({
      associated: z.number().int().nonnegative(),
      applicationId,
      resourceIds: z.array(resourceId),
    }),
  }),
  "resources.unlink": z.object({ data: resourceSchema }),
  "resources.systemdList": z.object({
    data: z.object({ services: z.array(systemdUnitSchema) }),
  }),
};
