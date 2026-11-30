/**
 * @file resource-discovery.ts
 * @project PipkerOps
 * @module stable-resource-discovery
 * @description 根据显式定位规则解释资源的当前容器或 systemd 服务实例集合和运行状态。
 * @logic 仅精确匹配节点内镜像（可选锁 Tag）、Compose 服务、固定标签、固定名称或 systemd 单元，不降级规则；单实例多匹配标记冲突。
 * @dependencies Docker contracts, resource contracts
 * @index_tags resources, identity, image, compose, systemd, matching
 * @author holic512
 */
import type { DockerContainer } from "./docker-contracts";
import type {
  ResourceLocator,
  SystemdInstance,
  SystemdUnit,
} from "./resource-contracts";

export function parseDockerImage(raw: string): {
  imageName: string;
  imageTag: string | null;
} {
  let ref = raw.trim();
  const at = ref.indexOf("@");
  if (at !== -1) ref = ref.slice(0, at);
  if (!ref || ref.startsWith("sha256:")) {
    return { imageName: ref, imageTag: null };
  }
  const lastSlash = ref.lastIndexOf("/");
  const lastColon = ref.lastIndexOf(":");
  let namePart = ref;
  let tagPart: string | null = null;
  if (lastColon > lastSlash) {
    namePart = ref.slice(0, lastColon);
    tagPart = ref.slice(lastColon + 1) || null;
  }
  for (const prefix of [
    "docker.io/library/",
    "index.docker.io/library/",
    "docker.io/",
    "index.docker.io/",
  ]) {
    if (namePart.startsWith(prefix)) {
      namePart = namePart.slice(prefix.length);
      break;
    }
  }
  return {
    imageName: namePart,
    imageTag: tagPart ?? (at === -1 ? "latest" : null),
  };
}

export function matchResource(
  locator: Pick<
    ResourceLocator,
    | "strategy"
    | "project"
    | "service"
    | "containerName"
    | "labelValue"
    | "imageName"
    | "imageTag"
  >,
  containers: DockerContainer[],
) {
  const instances = containers
    .filter((container) => {
      switch (locator.strategy) {
        case "image": {
          if (!locator.imageName) return false;
          const parsed = parseDockerImage(container.image);
          if (parsed.imageName !== locator.imageName) return false;
          if (locator.imageTag) {
            return parsed.imageTag === locator.imageTag;
          }
          return true;
        }
        case "compose":
          return (
            !!locator.project &&
            !!locator.service &&
            container.labels["com.docker.compose.project"] ===
              locator.project &&
            container.labels["com.docker.compose.service"] === locator.service
          );
        case "label":
          return (
            !!locator.labelValue &&
            container.labels["pipkerops.resource-id"] === locator.labelValue
          );
        case "name":
          return (
            !!locator.containerName &&
            container.name.replace(/^\//, "") === locator.containerName
          );
        default:
          return false;
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const identification =
    locator.strategy === "unconfirmed"
      ? "UNCONFIRMED"
      : !instances.length
        ? "MISSING"
        : locator.strategy !== "compose" && instances.length > 1
          ? "CONFLICT"
          : "LOCATED";
  const states = new Set(
    instances.map((instance) => instance.state.toLowerCase()),
  );
  const runtimeState = !instances.length
    ? "UNKNOWN"
    : states.has("dead") ||
        states.has("restarting") ||
        instances.some(
          (instance) =>
            instance.state.toLowerCase() === "exited" && !!instance.exitCode,
        )
      ? "FAILED"
      : [...states].every((state) => state === "running")
        ? "RUNNING"
        : [...states].every((state) =>
              ["exited", "created", "paused"].includes(state),
            )
          ? "STOPPED"
          : "PARTIAL";
  return { instances, identification, runtimeState };
}

export function matchSystemdResource(
  locator: Pick<ResourceLocator, "strategy" | "unitName">,
  units: SystemdUnit[],
): {
  instances: SystemdInstance[];
  identification: string;
  runtimeState: string;
} {
  if (locator.strategy === "unconfirmed") {
    return { instances: [], identification: "UNCONFIRMED", runtimeState: "UNKNOWN" };
  }
  if (locator.strategy !== "systemd" || !locator.unitName) {
    return { instances: [], identification: "MISSING", runtimeState: "UNKNOWN" };
  }
  const matched = units.filter(
    (unit) => unit.name === locator.unitName && unit.loadState !== "not-found",
  );
  if (!matched.length) {
    return { instances: [], identification: "MISSING", runtimeState: "UNKNOWN" };
  }
  const instances: SystemdInstance[] = matched
    .map((unit) => ({
      ...unit,
      kind: "systemd" as const,
      id: unit.name,
      state: unit.activeState,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const identification = instances.length > 1 ? "CONFLICT" : "LOCATED";
  const unit = instances[0];
  const active = unit.activeState.toLowerCase();
  const runtimeState =
    active === "active"
      ? "RUNNING"
      : active === "failed" ||
          (active === "inactive" && (unit.exitCode ?? 0) !== 0)
        ? "FAILED"
        : ["activating", "reloading", "deactivating"].includes(active)
          ? "PARTIAL"
          : active === "inactive"
            ? "STOPPED"
            : "UNKNOWN";
  return { instances, identification, runtimeState };
}

export function locatorForContainer(
  strategy: "image" | "compose" | "label" | "name",
  container: DockerContainer,
  options?: { imageName?: string; imageTag?: string | null },
): ResourceLocator {
  const parsed =
    strategy === "image" ? parseDockerImage(container.image) : null;
  const imageName =
    strategy === "image"
      ? options?.imageName
        ? parseDockerImage(options.imageName).imageName
        : parsed?.imageName || null
      : null;
  const imageTag =
    strategy === "image"
      ? options?.imageTag && options.imageTag.trim()
        ? options.imageTag.trim()
        : null
      : null;
  const project =
    strategy === "compose"
      ? container.labels["com.docker.compose.project"] || null
      : null;
  const service =
    strategy === "compose"
      ? container.labels["com.docker.compose.service"] || null
      : null;
  const containerName =
    strategy === "name" ? container.name.replace(/^\//, "") : null;
  const labelValue =
    strategy === "label"
      ? container.labels["pipkerops.resource-id"] || null
      : null;
  return {
    strategy,
    type: strategy === "compose" ? "compose" : "docker",
    project,
    service,
    containerName,
    labelValue,
    imageName,
    imageTag,
    unitName: null,
    locatorKey: JSON.stringify(
      strategy === "image"
        ? [strategy, imageName, imageTag ?? "*"]
        : strategy === "compose"
          ? [strategy, project, service]
          : [strategy, labelValue ?? containerName],
    ),
  };
}

export function locatorForSystemd(unitName: string): ResourceLocator {
  return {
    strategy: "systemd",
    type: "systemd",
    project: null,
    service: null,
    containerName: null,
    labelValue: null,
    imageName: null,
    imageTag: null,
    unitName,
    locatorKey: JSON.stringify(["systemd", unitName]),
  };
}

export const resourceFreshnessMs = 60000;

export const resourceTypeNames: Record<string, string> = {
  docker: "Docker 容器",
  compose: "Compose 服务",
  systemd: "systemd 服务",
};

export const resourceStrategyNames: Record<string, string> = {
  image: "镜像匹配",
  compose: "Compose 项目 / 服务",
  label: "资源标签",
  name: "固定容器名",
  systemd: "systemd 服务单元",
  unconfirmed: "待确认定位规则",
};

export const resourceIdentificationNames: Record<string, string> = {
  LOCATED: "已定位",
  MISSING: "缺失 / 待确认",
  CONFLICT: "定位冲突",
  STALE: "数据过期",
  UNCONFIRMED: "待确认",
};

export const resourceRuntimeStateNames: Record<string, string> = {
  RUNNING: "运行中",
  STOPPED: "已停止",
  FAILED: "失败",
  PARTIAL: "部分运行",
  UNKNOWN: "待确认",
};

export function formatResourceLocator(
  r: Pick<
    ResourceLocator,
    | "project"
    | "service"
    | "containerName"
    | "labelValue"
    | "imageName"
    | "imageTag"
    | "unitName"
  > & { strategy: string },
) {
  if (r.strategy === "image") {
    return r.imageName
      ? `${r.imageName}:${r.imageTag ?? "*"}`
      : "待确认镜像名称";
  }
  if (r.strategy === "compose") {
    return `${r.project ?? "—"} / ${r.service ?? "—"}`;
  }
  if (r.strategy === "label") {
    return `pipkerops.resource-id=${r.labelValue ?? "—"}`;
  }
  if (r.strategy === "name") {
    return r.containerName ?? "—";
  }
  if (r.strategy === "systemd") {
    return r.unitName ?? "—";
  }
  return "请重新指定实例与规则";
}
