/**
 * @file managed-resources.tsx
 * @project PipkerOps
 * @module managed-resource-ui
 * @description 长期资源列表（按节点分组、多维筛选、批量操作）、独立详情页及全类型登记/重绑工作流。
 * @logic 列表对标节点管理树形布局；详情以独立页面承载实例控制、日志查看、关联应用及操作记录；登记先预览再确认。
 * @dependencies shared UI, resource RPC, resource discovery, Docker/systemd operations
 * @index_tags resources, identity, discovery, systemd, image, applications, ui
 * @author holic512
 */
"use client";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import { Fragment, useMemo, useState } from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Filter,
  Link2,
  Plus,
  RotateCw,
  Server,
} from "lucide-react";
import { rpc, date, type AppData, type NodeData } from "@/lib/client";
import {
  isSystemdInstance,
  type ResourceData,
  type ResourceInstance,
  type SystemdUnit,
} from "@/lib/resource-contracts";
import {
  formatResourceLocator,
  parseDockerImage,
  resourceIdentificationNames,
  resourceRuntimeStateNames,
  resourceStrategyNames,
  resourceTypeNames,
} from "@/lib/resource-discovery";
import type {
  DockerContainer,
  DockerOperation,
  DockerOperationSummary,
} from "@/lib/docker-contracts";
import {
  DataTable,
  PageTitle,
  QueryState,
  Status,
  ResourceForm,
  useOperation,
  useQuery,
} from "./shared";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { NativeSelect } from "./ui/native-select";
import { Checkbox } from "./ui/checkbox";
import { BusinessDialog } from "./ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { ViewTabs } from "./ui/tabs";
import { OperationDialog } from "./docker-manager";

export const locatorText = formatResourceLocator;

const dockerActionLabels: Record<string, string> = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  remove: "删除实例",
};

const systemdActionLabels: Record<string, string> = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  reload: "重载配置",
  enable: "启用自启",
  disable: "禁用自启",
};

const operationMethodLabels: Record<string, string> = {
  "docker.action": "容器操作",
  "docker.pull": "拉取镜像",
  "compose.deploy": "Compose 部署",
  "systemd.action": "systemd 服务操作",
};

type RegistrationTarget = {
  nodeId: string;
  kind: "docker" | "systemd";
  containerId: string;
  unitName: string;
  composeProject?: string;
  resource?: ResourceData;
};

type Preview = {
  locator: Pick<
    ResourceData,
    | "strategy"
    | "project"
    | "service"
    | "containerName"
    | "labelValue"
    | "imageName"
    | "imageTag"
    | "unitName"
  > & { type: string; locatorKey: string | null };
  selected: ResourceInstance;
  instances: ResourceInstance[];
  identification: string;
  runtimeState: string;
  duplicates: { id: string; name: string }[];
};

function toggleArrayItem(items: string[], value: string, checked: boolean) {
  return checked
    ? items.includes(value)
      ? items
      : [...items, value]
    : items.filter((item) => item !== value);
}

function defaultStrategyForContainer(container?: DockerContainer) {
  if (!container) return "image";
  if (container.labels["pipkerops.resource-id"]) return "label";
  if (
    container.labels["com.docker.compose.project"] &&
    container.labels["com.docker.compose.service"]
  )
    return "compose";
  return "image";
}

function nodeIsOnline(node?: NodeData) {
  if (!node) return false;
  if (typeof node.connected === "boolean") return node.connected;
  return (
    node.status === "APPROVED" &&
    !node.connectionError &&
    !!node.lastSeenAt &&
    Date.now() - new Date(node.lastSeenAt).getTime() <= 60000
  );
}

export function ManagedResources({ resourceId }: { resourceId?: string }) {
  if (resourceId) {
    return <ResourceDetailPage resourceId={resourceId} />;
  }
  return <ResourceListView />;
}

function ResourceListView() {
  const search = useSearchParams();
  const initialType = search.get("type") ?? "";
  const initialUnit = search.get("unit") ?? "";
  const initialRegister = search.get("register") ?? "";
  const initialComposeProject = search.get("composeProject") ?? "";
  const initialNode = search.get("node") ?? "";

  const [query, setQuery] = useState("");
  const [nodeFilter, setNodeFilter] = useState(initialNode);
  const [types, setTypes] = useState<string[]>(() =>
    initialType && !initialUnit ? [initialType] : [],
  );
  const [strategies, setStrategies] = useState<string[]>([]);
  const [identifications, setIdentifications] = useState<string[]>(() => {
    const val = search.get("identification");
    return val ? [val] : [];
  });
  const [runtimeStates, setRuntimeStates] = useState<string[]>(() => {
    const val = search.get("runtimeState");
    return val ? [val] : [];
  });
  const [applicationId, setApplicationId] = useState(
    search.get("applicationId") ?? "",
  );
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [editing, setEditing] = useState<ResourceData | null>(null);
  const [batchAssocOpen, setBatchAssocOpen] = useState(false);

  const q = useQuery<ResourceData[]>("resources.list");
  const apps = useQuery<AppData[]>("applications.list");
  const nodes = useQuery<NodeData[]>("nodes.summary");
  const user = useQuery<{ role: string }>("users.me", {}, 0);
  const canWrite = !!user.data && user.data.role !== "VIEWER";

  const [registration, setRegistration] = useState<RegistrationTarget | null>(
    () => {
      if (initialRegister) {
        return {
          nodeId: initialNode,
          kind: "docker",
          containerId: initialRegister,
          unitName: "",
        };
      }
      if (initialComposeProject) {
        return {
          nodeId: initialNode,
          kind: "docker",
          containerId: "",
          unitName: "",
          composeProject: initialComposeProject,
        };
      }
      if (initialType === "systemd" && initialUnit) {
        return {
          nodeId: initialNode,
          kind: "systemd",
          containerId: "",
          unitName: initialUnit,
        };
      }
      return null;
    },
  );

  const refresh = () => Promise.all([q.mutate(), apps.mutate(), nodes.mutate()]);
  const op = useOperation(() => void refresh());

  const allResources = useMemo(() => q.data ?? [], [q.data]);
  const nodeMap = useMemo(
    () => new Map((nodes.data ?? []).map((n) => [n.id, n])),
    [nodes.data],
  );

  const activeFilterCount =
    types.length +
    strategies.length +
    identifications.length +
    runtimeStates.length +
    (applicationId ? 1 : 0);

  const filtering =
    !!query.trim() || !!nodeFilter || activeFilterCount > 0;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return allResources.filter((r) => {
      if (nodeFilter && r.nodeId !== nodeFilter) return false;
      if (types.length && !types.includes(r.type)) return false;
      if (strategies.length && !strategies.includes(r.strategy)) return false;
      if (
        identifications.length &&
        !identifications.includes(r.identification)
      )
        return false;
      if (runtimeStates.length && !runtimeStates.includes(r.runtimeState))
        return false;
      if (applicationId === "__independent__" && r.applications.length > 0)
        return false;
      if (
        applicationId &&
        applicationId !== "__independent__" &&
        !r.applications.some((a) => a.applicationId === applicationId)
      )
        return false;
      if (!needle) return true;
      const haystack = [
        r.name,
        r.id,
        r.node.name,
        r.type,
        r.strategy,
        r.project,
        r.service,
        r.containerName,
        r.labelValue,
        r.imageName,
        r.imageTag,
        r.unitName,
        locatorText(r),
        ...r.applications.map((a) => a.application.name),
        ...r.instances.flatMap((inst) =>
          isSystemdInstance(inst)
            ? [inst.name, inst.subState, inst.description]
            : [inst.name, inst.id, inst.image],
        ),
      ]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [
    allResources,
    query,
    nodeFilter,
    types,
    strategies,
    identifications,
    runtimeStates,
    applicationId,
  ]);

  const nodeGroups = useMemo(() => {
    const grouped = new Map<
      string,
      { nodeId: string; nodeName: string; items: ResourceData[] }
    >();
    for (const r of filtered) {
      const existing = grouped.get(r.nodeId);
      if (existing) existing.items.push(r);
      else
        grouped.set(r.nodeId, {
          nodeId: r.nodeId,
          nodeName: r.node.name,
          items: [r],
        });
    }
    return [...grouped.values()].sort((a, b) =>
      a.nodeName.localeCompare(b.nodeName, "zh-CN"),
    );
  }, [filtered]);

  const selectedResources = useMemo(
    () => filtered.filter((r) => selected.has(r.id)),
    [filtered, selected],
  );

  const clearFilters = () => {
    setQuery("");
    setNodeFilter("");
    setTypes([]);
    setStrategies([]);
    setIdentifications([]);
    setRuntimeStates([]);
    setApplicationId("");
    setSelected(new Set());
  };

  const batchDiscover = () => {
    const seen = new Set<string>();
    const targets: ResourceData[] = [];
    for (const r of selectedResources) {
      if (r.strategy === "unconfirmed") continue;
      const channelKey = `${r.nodeId}:${r.type === "systemd" ? "systemd" : "docker"}`;
      if (!seen.has(channelKey)) {
        seen.add(channelKey);
        targets.push(r);
      }
    }
    if (!targets.length) {
      return;
    }
    void op.run(async () => {
      await Promise.all(
        targets.map((r) => rpc("resources.discover", { resourceId: r.id })),
      );
      setSelected(new Set());
    }, `已刷新 ${targets.length} 个通道的资源发现`);
  };

  const colCount = canWrite ? 8 : 7;

  return (
    <>
      <PageTitle title="资源管理">
        <Button variant="outline" onClick={() => void refresh()}>
          <RotateCw size={15} />
          刷新
        </Button>
        <Button variant="outline" asChild>
          <Link href={`/docker${nodeFilter ? `?node=${nodeFilter}` : ""}`}>
            Docker / Compose
          </Link>
        </Button>
        {canWrite && (
          <Button
            disabled={!nodes.data?.length}
            onClick={() =>
              setRegistration({
                nodeId: nodeFilter || nodes.data?.[0]?.id || "",
                kind: "docker",
                containerId: "",
                unitName: "",
              })
            }
          >
            <Plus size={16} />
            登记资源
          </Button>
        )}
      </PageTitle>
      {op.ui}
      <div className="node-toolbar">
        <Input
          aria-label="搜索资源"
          placeholder="搜索资源名称、节点、镜像、标签或服务单元"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(new Set());
          }}
        />
        <NativeSelect
          aria-label="按节点筛选"
          value={nodeFilter}
          onChange={(event) => {
            setNodeFilter(event.target.value);
            setSelected(new Set());
          }}
        >
          <option value="">全部节点</option>
          {nodes.data?.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}
            </option>
          ))}
        </NativeSelect>
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline">
              <Filter size={15} />
              筛选条件{activeFilterCount ? `（${activeFilterCount}）` : ""}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            className="node-tag-menu resource-filter-menu"
            aria-label="资源筛选条件"
          >
            <div className="resource-filter-group">
              <strong>资源类型</strong>
              <div className="resource-filter-options">
                {(["docker", "compose", "systemd"] as const).map((val) => (
                  <label key={val}>
                    <Checkbox
                      checked={types.includes(val)}
                      onChange={(event) => {
                        setTypes(
                          toggleArrayItem(types, val, event.target.checked),
                        );
                        setSelected(new Set());
                      }}
                    />
                    {resourceTypeNames[val]}
                  </label>
                ))}
              </div>
            </div>
            <div className="resource-filter-group">
              <strong>定位策略</strong>
              <div className="resource-filter-options">
                {(
                  [
                    "image",
                    "compose",
                    "label",
                    "name",
                    "systemd",
                    "unconfirmed",
                  ] as const
                ).map((val) => (
                  <label key={val}>
                    <Checkbox
                      checked={strategies.includes(val)}
                      onChange={(event) => {
                        setStrategies(
                          toggleArrayItem(
                            strategies,
                            val,
                            event.target.checked,
                          ),
                        );
                        setSelected(new Set());
                      }}
                    />
                    {resourceStrategyNames[val]}
                  </label>
                ))}
              </div>
            </div>
            <div className="resource-filter-group">
              <strong>识别状态</strong>
              <div className="resource-filter-options">
                {(
                  [
                    "LOCATED",
                    "MISSING",
                    "CONFLICT",
                    "STALE",
                    "UNCONFIRMED",
                  ] as const
                ).map((val) => (
                  <label key={val}>
                    <Checkbox
                      checked={identifications.includes(val)}
                      onChange={(event) => {
                        setIdentifications(
                          toggleArrayItem(
                            identifications,
                            val,
                            event.target.checked,
                          ),
                        );
                        setSelected(new Set());
                      }}
                    />
                    {resourceIdentificationNames[val]}
                  </label>
                ))}
              </div>
            </div>
            <div className="resource-filter-group">
              <strong>运行状态</strong>
              <div className="resource-filter-options">
                {(
                  ["RUNNING", "STOPPED", "FAILED", "PARTIAL", "UNKNOWN"] as const
                ).map((val) => (
                  <label key={val}>
                    <Checkbox
                      checked={runtimeStates.includes(val)}
                      onChange={(event) => {
                        setRuntimeStates(
                          toggleArrayItem(
                            runtimeStates,
                            val,
                            event.target.checked,
                          ),
                        );
                        setSelected(new Set());
                      }}
                    />
                    {resourceRuntimeStateNames[val]}
                  </label>
                ))}
              </div>
            </div>
            <div className="resource-filter-group">
              <strong>关联应用</strong>
              <NativeSelect
                aria-label="筛选关联应用"
                value={applicationId}
                onChange={(event) => {
                  setApplicationId(event.target.value);
                  setSelected(new Set());
                }}
              >
                <option value="">全部应用</option>
                <option value="__independent__">独立资源（未关联应用）</option>
                {apps.data?.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </PopoverContent>
        </Popover>
        {filtering && (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            清空筛选
          </Button>
        )}
        <span className="muted node-result-count">
          {filtering ? `${filtered.length} / ` : ""}
          {allResources.length} 个资源
        </span>
        <Button
          variant="ghost"
          size="sm"
          disabled={filtering || !nodeGroups.length}
          onClick={() => setCollapsed(new Set())}
        >
          全部展开
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={filtering || !nodeGroups.length}
          onClick={() =>
            setCollapsed(new Set(nodeGroups.map((group) => group.nodeId)))
          }
        >
          全部折叠
        </Button>
      </div>
      {selectedResources.length > 0 && canWrite && (
        <div
          className="node-selection-bar"
          role="region"
          aria-label="已选资源操作"
        >
          <strong>已选 {selectedResources.length} 个资源</strong>
          <Button
            variant="outline"
            size="sm"
            disabled={op.busy}
            onClick={batchDiscover}
          >
            <RotateCw size={15} />
            批量刷新发现
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={op.busy || !apps.data?.length}
            onClick={() => setBatchAssocOpen(true)}
          >
            <Link2 size={15} />
            批量关联应用
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setSelected(new Set())}
          >
            取消选择
          </Button>
        </div>
      )}
      <QueryState
        loading={q.isLoading || user.isLoading}
        error={q.error ?? user.error}
        retry={() => void refresh()}
        empty={!filtered.length}
        emptyTitle={
          filtering ? "没有符合筛选条件的长期资源" : "还没有已登记的长期资源"
        }
        emptyText={
          filtering
            ? "调整搜索关键词或清空筛选条件。"
            : "点击「登记资源」绑定 Docker 容器、Compose 服务或 systemd 系统服务，获得跨重建保留的平台身份与共享应用关联。"
        }
      >
        <DataTable
          label="长期资源按节点分组表格"
          className="node-tree-table"
          headers={[
            ...(canWrite
              ? [
                  <Checkbox
                    key="selection"
                    aria-label="全选筛选结果中的资源"
                    disabled={!filtered.length || op.busy}
                    checked={
                      !!filtered.length &&
                      selectedResources.length === filtered.length
                    }
                    ref={(element) => {
                      if (element)
                        element.indeterminate =
                          selectedResources.length > 0 &&
                          selectedResources.length < filtered.length;
                    }}
                    onChange={(event) =>
                      setSelected(
                        new Set(
                          event.target.checked
                            ? filtered.map((item) => item.id)
                            : [],
                        ),
                      )
                    }
                  />,
                ]
              : []),
            "资源 / 类型",
            "定位规则",
            "识别 / 运行",
            "当前实例",
            "关联应用",
            "最近发现",
            "操作",
          ]}
        >
          {nodeGroups.map((group) => {
            const expanded = filtering || !collapsed.has(group.nodeId);
            const node = nodeMap.get(group.nodeId);
            const locatedCount = group.items.filter(
              (item) => item.identification === "LOCATED",
            ).length;
            return (
              <Fragment key={group.nodeId}>
                <tr className="node-folder-row">
                  <td colSpan={colCount - 1}>
                    <div className="node-tree-name">
                      <button
                        data-ui-native="节点分组展开按钮保留树表格折叠状态与键盘交互"
                        type="button"
                        className="node-folder-toggle"
                        aria-label={`${expanded ? "折叠" : "展开"}节点 ${group.nodeName} 的资源`}
                        aria-expanded={expanded}
                        disabled={filtering}
                        onClick={() =>
                          setCollapsed((previous) => {
                            const next = new Set(previous);
                            if (next.has(group.nodeId))
                              next.delete(group.nodeId);
                            else next.add(group.nodeId);
                            return next;
                          })
                        }
                      >
                        <ChevronRight
                          size={15}
                          className={expanded ? "node-chevron-open" : ""}
                        />
                        <Server size={16} />
                        <span>{group.nodeName}</span>
                      </button>
                      {node && (
                        <Status
                          value={
                            node.status === "APPROVED"
                              ? nodeIsOnline(node)
                                ? "online"
                                : "offline"
                              : node.status
                          }
                        />
                      )}
                      <span className="node-folder-count">
                        {group.items.length} 个资源
                        <span>已定位 {locatedCount}</span>
                      </span>
                    </div>
                  </td>
                  <td className="node-row-actions">
                    {canWrite && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={op.busy}
                        onClick={() =>
                          setRegistration({
                            nodeId: group.nodeId,
                            kind: "docker",
                            containerId: "",
                            unitName: "",
                          })
                        }
                      >
                        <Plus size={14} />
                        登记资源
                      </Button>
                    )}
                  </td>
                </tr>
                {expanded &&
                  group.items.map((r) => {
                    const isSelected = selected.has(r.id);
                    return (
                      <tr
                        key={r.id}
                        className={isSelected ? "node-selected" : undefined}
                      >
                        {canWrite && (
                          <td className="node-check">
                            <Checkbox
                              aria-label={`选择资源 ${r.name}`}
                              checked={isSelected}
                              disabled={op.busy}
                              onChange={(event) =>
                                setSelected((previous) => {
                                  const next = new Set(previous);
                                  if (event.target.checked) next.add(r.id);
                                  else next.delete(r.id);
                                  return next;
                                })
                              }
                            />
                          </td>
                        )}
                        <th scope="row" className="node-identity">
                          <Button variant="link" className="entity-link" asChild>
                            <Link href={`/resources/${r.id}`}>{r.name}</Link>
                          </Button>
                          <small>
                            {resourceTypeNames[r.type] ?? r.type}
                            {r.type === "compose" ? " · 支持多副本" : ""}
                          </small>
                        </th>
                        <td>
                          <div className="node-labels">
                            <span className="node-label">
                              {resourceStrategyNames[r.strategy] ?? r.strategy}
                            </span>
                          </div>
                          <small className="muted">{locatorText(r)}</small>
                        </td>
                        <td>
                          <Status value={r.identification} />
                          <div className="resource-instance-list">
                            <Status
                              value={
                                r.runtimeState === "RUNNING"
                                  ? "running"
                                  : r.runtimeState
                              }
                            />
                          </div>
                        </td>
                        <td>
                          {r.instances.length ? (
                            <div className="resource-instance-list">
                              {r.instances.slice(0, 3).map((inst) => (
                                <small key={inst.id}>
                                  {isSystemdInstance(inst)
                                    ? `${inst.name}（${inst.subState}${inst.unitFileState ? ` · ${inst.unitFileState}` : ""}）`
                                    : `${inst.name} · ${inst.id.slice(0, 12)}`}
                                </small>
                              ))}
                              {r.instances.length > 3 && (
                                <small className="muted">
                                  另有 {r.instances.length - 3} 个实例
                                </small>
                              )}
                            </div>
                          ) : (
                            <span className="muted">暂无匹配实例</span>
                          )}
                        </td>
                        <td>
                          {r.applications.length ? (
                            <div className="node-labels">
                              {r.applications.map((a) => (
                                <Link
                                  key={a.applicationId}
                                  href={`/applications?applicationId=${a.applicationId}`}
                                  className="node-label"
                                >
                                  {a.application.name}
                                </Link>
                              ))}
                            </div>
                          ) : (
                            <span className="muted">独立资源</span>
                          )}
                        </td>
                        <td>{date(r.lastDiscoveredAt)}</td>
                        <td className="node-row-actions">
                          <div className="inline-actions">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={op.busy}
                              aria-label={`刷新发现 ${r.name}`}
                              onClick={() =>
                                void op.run(() =>
                                  rpc("resources.discover", {
                                    resourceId: r.id,
                                  }),
                                )
                              }
                            >
                              刷新
                            </Button>
                            {canWrite && (
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={op.busy}
                                onClick={() => setEditing(r)}
                              >
                                编辑
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`查看 ${r.name} 详情`}
                              asChild
                            >
                              <Link href={`/resources/${r.id}`}>
                                <ArrowUpRight size={15} />
                              </Link>
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
              </Fragment>
            );
          })}
        </DataTable>
      </QueryState>
      {registration && (
        <ResourceRegistration
          {...registration}
          nodes={nodes.data ?? []}
          close={() => setRegistration(null)}
          saved={() => {
            setRegistration(null);
            void refresh();
          }}
        />
      )}
      {editing && (
        <ResourceEditDialog
          resource={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void refresh();
          }}
        />
      )}
      {batchAssocOpen && selectedResources.length > 0 && (
        <BatchAssociateDialog
          resources={selectedResources}
          apps={apps.data ?? []}
          onClose={() => setBatchAssocOpen(false)}
          onSaved={() => {
            setBatchAssocOpen(false);
            setSelected(new Set());
            void refresh();
          }}
        />
      )}
    </>
  );
}

function ResourceDetailPage({ resourceId }: { resourceId: string }) {
  const router = useRouter();
  const detail = useQuery<ResourceData>("resources.get", { resourceId });
  const apps = useQuery<AppData[]>("applications.list");
  const opsQuery = useQuery<DockerOperationSummary[]>(
    "resources.operations",
    { resourceId },
    0,
  );
  const user = useQuery<{ role: string }>("users.me", {}, 0);
  const canWrite = !!user.data && user.data.role !== "VIEWER";

  const [tab, setTab] = useState("instances");
  const [instanceId, setInstanceId] = useState("");
  const [tail, setTail] = useState(200);
  const [logs, setLogs] = useState<{ output: string; truncated: boolean } | null>(
    null,
  );
  const [operationId, setOperationId] = useState("");
  const [editOpen, setEditOpen] = useState(false);
  const [rebindOpen, setRebindOpen] = useState(false);
  const [assocAppId, setAssocAppId] = useState("");
  const [pendingKeys, setPendingKeys] = useState<Record<string, string>>({});

  const refresh = () =>
    Promise.all([detail.mutate(), opsQuery.mutate(), apps.mutate()]);
  const op = useOperation(() => void refresh());
  const r = detail.data;

  const current =
    r?.instances.find((c) => c.id === instanceId) ??
    (r?.instances.length === 1 ? r.instances[0] : undefined);
  const affected =
    r?.applications.map((a) => a.application.name).join("、") || "无关联应用";
  const unlinkedApps =
    apps.data?.filter(
      (a) => !r?.applications.some((l) => l.applicationId === a.id),
    ) ?? [];
  const effectiveAssocAppId = unlinkedApps.some((a) => a.id === assocAppId)
    ? assocAppId
    : (unlinkedApps[0]?.id ?? "");

  const isSystemd = r?.type === "systemd";
  const actionLabels = isSystemd ? systemdActionLabels : dockerActionLabels;
  const actionList = isSystemd
    ? ["start", "stop", "restart", "reload", "enable", "disable"]
    : ["start", "stop", "restart", "remove"];

  const loadLogs = () => {
    if (!r || !current) return;
    void op.run(async () => {
      const result = await rpc<{ output: string; truncated: boolean }>(
        "resources.logs",
        {
          resourceId: r.id,
          expectedInstanceId: current.id,
          ...(isSystemd ? {} : { expectedContainerId: current.id }),
          tail,
        },
      );
      setLogs(result);
      return result;
    });
  };

  return (
    <>
      <Button variant="link" asChild>
        <Link href="/resources" className="back-link">
          <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
          资源管理
        </Link>
      </Button>
      <PageTitle title={r?.name ?? "资源详情"}>
        <Button
          variant="outline"
          disabled={!r || op.busy}
          onClick={() =>
            r &&
            void op.run(() => rpc("resources.discover", { resourceId: r.id }))
          }
        >
          <RotateCw size={15} />
          重新发现
        </Button>
        {canWrite && r && (
          <Button
            variant="outline"
            disabled={op.busy}
            onClick={() => setEditOpen(true)}
          >
            编辑名称
          </Button>
        )}
        {canWrite && r && (
          <Button
            variant="outline"
            disabled={op.busy}
            onClick={() => setRebindOpen(true)}
          >
            调整定位规则
          </Button>
        )}
        {canWrite && r && (
          <Button
            variant="destructive"
            disabled={op.busy}
            onClick={() =>
              op.ask(
                "删除长期资源？",
                `将永久删除资源「${r.name}」的平台登记记录（仅当无关联应用、无历史部署且无操作审计记录时允许删除；不会影响节点上的实际运行实例）。`,
                async () => {
                  await rpc("resources.delete", {
                    resourceId: r.id,
                    confirmed: true,
                  });
                  router.push("/resources");
                },
              )
            }
          >
            删除资源
          </Button>
        )}
      </PageTitle>
      {op.ui}
      <QueryState
        loading={detail.isLoading}
        error={detail.error}
        retry={() => void detail.mutate()}
        empty={!r}
        emptyTitle="资源不存在或无访问权限"
        emptyText="返回资源列表查看全部已登记资源。"
      >
        {r && (
          <>
            <div className="surface node-detail-summary">
              <Status value={r.identification} />
              <Status
                value={r.runtimeState === "RUNNING" ? "running" : r.runtimeState}
              />
              <dl className="node-detail-fields">
                <div>
                  <dt>类型</dt>
                  <dd>{resourceTypeNames[r.type] ?? r.type}</dd>
                </div>
                <div>
                  <dt>所属节点</dt>
                  <dd>
                    <Button variant="link" asChild>
                      <Link href={`/nodes/${r.nodeId}`}>{r.node.name}</Link>
                    </Button>
                  </dd>
                </div>
                <div>
                  <dt>定位规则</dt>
                  <dd>
                    {resourceStrategyNames[r.strategy] ?? r.strategy} ·{" "}
                    <code>{locatorText(r)}</code>
                  </dd>
                </div>
                <div>
                  <dt>最近发现</dt>
                  <dd>{date(r.lastDiscoveredAt)}</dd>
                </div>
                <div>
                  <dt>最近匹配</dt>
                  <dd>{date(r.lastSeenAt)}</dd>
                </div>
                <div>
                  <dt>UUID</dt>
                  <dd>
                    <code>{r.id}</code>
                  </dd>
                </div>
              </dl>
            </div>
            {r.discoveryError && (
              <p role="alert" className="resource-banner resource-banner-error">
                {r.discoveryError}。已保留上次识别实例，仅在重新成功定位后允许执行操作。
                {r.discoveryError.includes("升级 Agent") && (
                  <>
                    {" "}
                    <Button variant="link" size="sm" asChild>
                      <Link href="/updates">前往版本更新</Link>
                    </Button>
                  </>
                )}
              </p>
            )}
            {r.identification === "MISSING" && (
              <p role="status" className="resource-banner">
                当前未发现匹配实例，资源 UUID 与关联应用已保留。可在重新部署后点「重新发现」，或点击「调整定位规则」重新指定。
              </p>
            )}
            {r.identification === "CONFLICT" && (
              <p role="alert" className="resource-banner resource-banner-error">
                单实例定位规则匹配到多个运行实例，已禁用直接控制。请点击「调整定位规则」切换为锁定镜像 Tag、固定容器名或添加{" "}
                <code>pipkerops.resource-id</code> 标签。
              </p>
            )}
            {r.identification === "UNCONFIRMED" && (
              <p role="status" className="resource-banner">
                该记录来自历史迁移数据，尚未确认定位规则。请点击「调整定位规则」完成绑定。
              </p>
            )}

            <ViewTabs
              label="资源详情视图"
              value={tab}
              onValueChange={setTab}
              items={[
                { value: "instances", label: "实例与控制" },
                {
                  value: "applications",
                  label: `关联应用（${r.applications.length}）`,
                },
                { value: "operations", label: "定位规则与操作记录" },
              ]}
            >
              {tab === "instances" ? (
                <section className="panel resource-detail-stack">
                  <div className="panel-header">
                    <h2>
                      {isSystemd
                        ? "systemd 服务单元"
                        : r.type === "compose"
                          ? "Compose 服务实例"
                          : "当前容器实例"}
                    </h2>
                    <span className="muted">
                      共享资源操作将影响：{affected}
                    </span>
                  </div>
                  <QueryState
                    loading={false}
                    retry={() => {}}
                    empty={!r.instances.length}
                    emptyTitle="暂无当前匹配实例"
                    emptyText="实例未启动、已移除或尚未匹配当前规则；点击顶部「重新发现」刷新。"
                  >
                    {isSystemd ? (
                      <DataTable
                        label="systemd 服务单元详情"
                        headers={[
                          "服务单元",
                          "Load / Active / Sub",
                          "开机自启",
                          "MainPID",
                          "描述",
                        ]}
                      >
                        {r.instances.map((inst) => {
                          if (!isSystemdInstance(inst)) return null;
                          return (
                            <tr key={inst.id}>
                              <th scope="row">
                                <code>{inst.name}</code>
                              </th>
                              <td>
                                <Status value={inst.activeState} />{" "}
                                <small className="muted">
                                  {inst.loadState} / {inst.subState}
                                </small>
                              </td>
                              <td>{inst.unitFileState || "—"}</td>
                              <td>
                                {inst.mainPid && inst.mainPid > 0
                                  ? inst.mainPid
                                  : "—"}
                              </td>
                              <td>{inst.description || "—"}</td>
                            </tr>
                          );
                        })}
                      </DataTable>
                    ) : (
                      <DataTable
                        label="Docker 容器实例"
                        headers={["容器", "短 ID", "镜像与 Tag", "状态"]}
                      >
                        {r.instances.map((inst) => {
                          if (isSystemdInstance(inst)) return null;
                          return (
                            <tr key={inst.id}>
                              <th scope="row">{inst.name}</th>
                              <td>
                                <code title={inst.id}>
                                  {inst.id.slice(0, 12)}
                                </code>
                              </td>
                              <td>
                                <code>{inst.image}</code>
                              </td>
                              <td>
                                <Status value={inst.state} />
                                {inst.status && (
                                  <small className="muted"> {inst.status}</small>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </DataTable>
                    )}
                  </QueryState>
                  {r.instances.length > 1 && (
                    <label>
                      选择操作实例
                      <NativeSelect
                        value={instanceId}
                        onChange={(e) => setInstanceId(e.target.value)}
                      >
                        <option value="">请选择明确实例</option>
                        {r.instances.map((inst) => (
                          <option key={inst.id} value={inst.id}>
                            {inst.name} · {inst.id.slice(0, 12)}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                  )}
                  <div className="inline-actions">
                    {canWrite &&
                      actionList.map((action) => (
                        <Button
                          key={action}
                          variant={
                            action === "remove" ? "destructive" : "outline"
                          }
                          disabled={
                            !current ||
                            r.identification !== "LOCATED" ||
                            op.busy
                          }
                          onClick={() => {
                            const fingerprint = `${current!.id}:${action}`;
                            const key =
                              pendingKeys[fingerprint] ?? crypto.randomUUID();
                            if (!pendingKeys[fingerprint]) {
                              setPendingKeys((prev) => ({
                                ...prev,
                                [fingerprint]: key,
                              }));
                            }
                            op.ask(
                              `确认${actionLabels[action] ?? action}${isSystemd ? "服务" : "容器"}？`,
                              `资源：${r.name}（${r.id}）；节点：${r.node.name}；目标实例：${current!.id}；操作：${actionLabels[action] ?? action}；受影响应用：${affected}。执行前将重新校验当前实例身份。`,
                              async () => {
                                const result = await rpc<DockerOperation>(
                                  "resources.action",
                                  {
                                    resourceId: r.id,
                                    expectedInstanceId: current!.id,
                                    ...(isSystemd
                                      ? {}
                                      : { expectedContainerId: current!.id }),
                                    action,
                                    confirmed: true,
                                    idempotencyKey: key,
                                  },
                                );
                                setOperationId(result.id);
                                if (result.status !== "UNKNOWN") {
                                  setPendingKeys((prev) => {
                                    const next = { ...prev };
                                    delete next[fingerprint];
                                    return next;
                                  });
                                }
                                return result;
                              },
                            );
                          }}
                        >
                          {actionLabels[action] ?? action}
                        </Button>
                      ))}
                    {!isSystemd && current && canWrite && (
                      <Button variant="outline" asChild>
                        <Link
                          href={`/terminal?${new URLSearchParams({
                            node: r.nodeId,
                            target: current.id,
                            resourceId: r.id,
                          })}`}
                        >
                          远程工作台
                        </Link>
                      </Button>
                    )}
                    {r.strategy === "compose" && (
                      <Button variant="outline" asChild>
                        <Link
                          href={`/docker?${new URLSearchParams({
                            resourceId: r.id,
                            action: "compose.deploy",
                          })}`}
                        >
                          部署配置与更新
                        </Link>
                      </Button>
                    )}
                  </div>
                  {!isSystemd && (
                    <p className="muted">
                      删除容器实例会保留资源 UUID 与全部应用关联；历史操作和已建立的终端会话保持原实例目标。
                    </p>
                  )}
                  <section className="resource-log-panel">
                    <div className="resource-log-header">
                      <h3>
                        {isSystemd
                          ? "服务日志（journalctl）"
                          : "容器标准输出日志"}
                      </h3>
                      <div className="resource-log-controls">
                        <NativeSelect
                          aria-label="日志行数"
                          value={String(tail)}
                          onChange={(e) => setTail(Number(e.target.value))}
                        >
                          {[100, 200, 500, 1000].map((n) => (
                            <option key={n} value={n}>
                              最近 {n} 行
                            </option>
                          ))}
                        </NativeSelect>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={
                            !current ||
                            r.identification !== "LOCATED" ||
                            op.busy
                          }
                          onClick={loadLogs}
                        >
                          <RotateCw size={14} />
                          {logs === null ? "读取日志" : "刷新日志"}
                        </Button>
                      </div>
                    </div>
                    {logs !== null && (
                      <>
                        <pre className="terminal-output">
                          {logs.output || "暂无日志输出"}
                        </pre>
                        {logs.truncated && (
                          <p className="muted">日志已达单次读取上限，已截断。</p>
                        )}
                      </>
                    )}
                  </section>
                </section>
              ) : tab === "applications" ? (
                <section className="panel resource-detail-stack">
                  <div className="panel-header">
                    <h2>关联应用</h2>
                    <span className="muted">
                      共享资源操作将影响：{affected}
                    </span>
                  </div>
                  <QueryState
                    loading={false}
                    retry={() => {}}
                    empty={!r.applications.length}
                    emptyTitle="尚未关联任何应用"
                    emptyText="长期资源可被一个或多个应用共同引用；下方可选择已有应用建立关联。"
                  >
                    <DataTable
                      label="已关联应用"
                      headers={["应用名称", "操作"]}
                    >
                      {r.applications.map((a) => (
                        <tr key={a.applicationId}>
                          <th scope="row">
                            <Button variant="link" asChild>
                              <Link
                                href={`/applications?applicationId=${a.applicationId}`}
                              >
                                {a.application.name}
                              </Link>
                            </Button>
                          </th>
                          <td>
                            {canWrite && (
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={op.busy}
                                onClick={() =>
                                  op.ask(
                                    "解除此应用关联？",
                                    `只解除 ${a.application.name} 与 ${r.name} 的关系。其他应用与当前资源身份继续保留。`,
                                    () =>
                                      rpc("resources.unlink", {
                                        resourceId: r.id,
                                        applicationId: a.applicationId,
                                        confirmed: true,
                                      }),
                                  )
                                }
                              >
                                解除关联
                              </Button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </DataTable>
                  </QueryState>
                  {canWrite && (
                    <form
                      className="form-panel resource-detail-stack"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!effectiveAssocAppId) return;
                        void op.run(() =>
                          rpc("resources.associate", {
                            resourceId: r.id,
                            applicationId: effectiveAssocAppId,
                          }),
                        );
                      }}
                    >
                      <label>
                        添加关联应用
                        <NativeSelect
                          value={effectiveAssocAppId}
                          disabled={!unlinkedApps.length || op.busy}
                          onChange={(e) => setAssocAppId(e.target.value)}
                        >
                          {unlinkedApps.length ? (
                            unlinkedApps.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name}
                              </option>
                            ))
                          ) : (
                            <option value="">全部应用均已关联</option>
                          )}
                        </NativeSelect>
                      </label>
                      <div>
                        <Button
                          type="submit"
                          disabled={!effectiveAssocAppId || op.busy}
                        >
                          建立关联
                        </Button>
                      </div>
                    </form>
                  )}
                </section>
              ) : (
                <div className="resource-detail-stack">
                  <section className="panel resource-detail-stack">
                    <div className="panel-header">
                      <h2>定位契约</h2>
                      <span className="muted">
                        仅按以下显式规则精确匹配，不跨策略猜测降级
                      </span>
                    </div>
                    <dl className="node-detail-fields">
                      <div>
                        <dt>定位策略</dt>
                        <dd>
                          {resourceStrategyNames[r.strategy] ?? r.strategy}
                        </dd>
                      </div>
                      <div>
                        <dt>匹配键</dt>
                        <dd>
                          <code>{r.locatorKey ?? "—"}</code>
                        </dd>
                      </div>
                      {r.imageName && (
                        <div>
                          <dt>镜像仓库</dt>
                          <dd>
                            <code>{r.imageName}</code>
                          </dd>
                        </div>
                      )}
                      {r.strategy === "image" && (
                        <div>
                          <dt>Tag 约束</dt>
                          <dd>
                            {r.imageTag ? (
                              <code>{r.imageTag}</code>
                            ) : (
                              "不锁版本 Tag（版本升级重建自动衔接）"
                            )}
                          </dd>
                        </div>
                      )}
                      {r.unitName && (
                        <div>
                          <dt>systemd 单元</dt>
                          <dd>
                            <code>{r.unitName}</code>
                          </dd>
                        </div>
                      )}
                    </dl>
                    {r.strategy === "label" && r.labelValue && (
                      <pre className="code-block">{`# Compose 服务配置\nlabels:\n  pipkerops.resource-id: "${r.labelValue}"\n\n# docker run 参数\n--label pipkerops.resource-id=${r.labelValue}`}</pre>
                    )}
                  </section>
                  <section className="panel">
                    <div className="panel-header">
                      <h2>近期操作记录</h2>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void opsQuery.mutate()}
                      >
                        <RotateCw size={14} />
                        刷新记录
                      </Button>
                    </div>
                    <QueryState
                      loading={opsQuery.isLoading}
                      error={opsQuery.error}
                      retry={() => void opsQuery.mutate()}
                      empty={!opsQuery.data?.length}
                      emptyTitle="暂无操作记录"
                      emptyText="通过资源详情发起启停、重启、重载、自启或删除实例操作后，将在此保留完整审计日志。"
                    >
                      <DataTable
                        label="资源操作记录"
                        headers={["时间", "动作", "目标实例", "状态", "详情"]}
                      >
                        {opsQuery.data?.map((item) => (
                          <tr key={item.id}>
                            <td>{date(item.createdAt)}</td>
                            <td>
                              {item.action
                                ? `${actionLabels[item.action] ?? dockerActionLabels[item.action] ?? systemdActionLabels[item.action] ?? item.action}`
                                : (operationMethodLabels[item.method] ??
                                  item.method)}
                            </td>
                            <td>
                              <code>{item.target}</code>
                            </td>
                            <td>
                              <Status value={item.status} />
                            </td>
                            <td>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setOperationId(item.id)}
                              >
                                查看日志
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </DataTable>
                    </QueryState>
                  </section>
                </div>
              )}
            </ViewTabs>
          </>
        )}
      </QueryState>
      {editOpen && r && (
        <ResourceEditDialog
          resource={r}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false);
            void refresh();
          }}
        />
      )}
      {rebindOpen && r && (
        <ResourceRegistration
          nodeId={r.nodeId}
          kind={r.type === "systemd" ? "systemd" : "docker"}
          containerId={
            r.type !== "systemd" && r.instances[0] ? r.instances[0].id : ""
          }
          unitName={r.unitName ?? ""}
          resource={r}
          nodes={[r.node as unknown as NodeData]}
          close={() => setRebindOpen(false)}
          saved={() => {
            setRebindOpen(false);
            void refresh();
          }}
        />
      )}
      {operationId && (
        <OperationDialog
          id={operationId}
          onClose={() => setOperationId("")}
          onStatus={() => {}}
          onCompleted={() => void refresh()}
        />
      )}
    </>
  );
}

function ResourceEditDialog({
  resource,
  onClose,
  onSaved,
}: {
  resource: ResourceData;
  onClose: () => void;
  onSaved: () => void;
}) {
  const op = useOperation(onSaved, true);
  return (
    <BusinessDialog
      title="编辑资源名称"
      description={resource.id}
      size="form"
      operation={op}
      onClose={onClose}
    >
      <ResourceForm
        busy={op.busy}
        fields={[
          {
            name: "name",
            label: "资源名称",
            required: true,
            defaultValue: resource.name,
          },
        ]}
        submit="保存名称"
        onSubmit={(d) =>
          op.run(() =>
            rpc("resources.update", { resourceId: resource.id, ...d }),
          )
        }
      />
    </BusinessDialog>
  );
}

function BatchAssociateDialog({
  resources,
  apps,
  onClose,
  onSaved,
}: {
  resources: ResourceData[];
  apps: AppData[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const op = useOperation(onSaved, true);
  const [applicationId, setApplicationId] = useState(apps[0]?.id ?? "");
  return (
    <BusinessDialog
      title="批量关联应用"
      description={`将把已选 ${resources.length} 个资源同时关联到目标应用。`}
      size="form"
      operation={op}
      formId="batch-associate-form"
      submit="确认关联"
      disabled={!applicationId}
      onClose={onClose}
    >
      <form
        id="batch-associate-form"
        className="dialog-fields"
        onSubmit={(e) => {
          e.preventDefault();
          if (!applicationId) return;
          void op.run(() =>
            rpc("resources.associateBatch", {
              resourceIds: resources.map((r) => r.id),
              applicationId,
            }),
          );
        }}
      >
        <label>
          目标应用
          <NativeSelect
            required
            value={applicationId}
            onChange={(e) => setApplicationId(e.target.value)}
          >
            {apps.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </NativeSelect>
        </label>
        <p className="muted node-move-names">
          已选资源：{resources.map((r) => r.name).join("、")}
        </p>
      </form>
    </BusinessDialog>
  );
}

function ResourceRegistration({
  nodeId: initialNodeId,
  kind: initialKind,
  containerId: initialContainerId,
  unitName: initialUnitName,
  composeProject,
  resource,
  nodes,
  close,
  saved,
}: RegistrationTarget & {
  nodes: NodeData[];
  close: () => void;
  saved: (resource?: ResourceData) => void;
}) {
  const [nodeId, setNodeId] = useState(
    resource?.nodeId ?? (initialNodeId || nodes[0]?.id || ""),
  );
  const [kind, setKind] = useState<"docker" | "systemd">(
    resource
      ? resource.type === "systemd"
        ? "systemd"
        : "docker"
      : initialKind,
  );
  const [instanceFilter, setInstanceFilter] = useState(composeProject ?? "");
  const [containerId, setContainerId] = useState(initialContainerId);
  const [unitName, setUnitName] = useState(
    initialUnitName || resource?.unitName || "",
  );
  const [name, setName] = useState(
    resource?.name ??
      (initialUnitName ? initialUnitName.replace(/\.service$/, "") : ""),
  );
  const [strategyOverride, setStrategyOverride] = useState<string | null>(() =>
    resource && resource.strategy !== "unconfirmed"
      ? resource.strategy
      : composeProject
        ? "compose"
        : null,
  );
  const [lockTag, setLockTag] = useState(!!resource?.imageTag);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [persistent, setPersistent] = useState(false);
  const [draftLabel] = useState(() => crypto.randomUUID());
  const op = useOperation(undefined, true);

  const containers = useQuery<{ containers: DockerContainer[] }>(
    kind === "docker" && nodeId ? "docker.list" : null,
    { nodeId },
    0,
  );
  const systemdServices = useQuery<{ services: SystemdUnit[] }>(
    kind === "systemd" && nodeId ? "resources.systemdList" : null,
    { nodeId },
    0,
  );

  const filteredContainers = useMemo(() => {
    const list = containers.data?.containers ?? [];
    const needle = instanceFilter.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((c) => {
      const text = [
        c.name,
        c.id,
        c.image,
        c.labels["com.docker.compose.project"],
        c.labels["com.docker.compose.service"],
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return text.includes(needle);
    });
  }, [containers.data?.containers, instanceFilter]);

  const filteredServices = useMemo(() => {
    const list = systemdServices.data?.services ?? [];
    const needle = instanceFilter.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((s) =>
      `${s.name} ${s.description}`.toLowerCase().includes(needle),
    );
  }, [systemdServices.data?.services, instanceFilter]);

  const effectiveContainerId = useMemo(() => {
    const all = containers.data?.containers ?? [];
    if (containerId && all.some((c) => c.id === containerId)) return containerId;
    if (composeProject) {
      const match = all.find(
        (c) => c.labels["com.docker.compose.project"] === composeProject,
      );
      if (match) return match.id;
    }
    return filteredContainers[0]?.id ?? "";
  }, [
    containers.data?.containers,
    containerId,
    composeProject,
    filteredContainers,
  ]);

  const selectedContainer = (containers.data?.containers ?? []).find(
    (c) => c.id === effectiveContainerId,
  );

  const effectiveUnitName = useMemo(() => {
    const all = systemdServices.data?.services ?? [];
    if (unitName && all.some((s) => s.name === unitName)) return unitName;
    return filteredServices[0]?.name ?? unitName;
  }, [systemdServices.data?.services, unitName, filteredServices]);

  const selectedService = (systemdServices.data?.services ?? []).find(
    (s) => s.name === effectiveUnitName,
  );

  const strategy =
    kind === "systemd"
      ? "systemd"
      : (strategyOverride ?? defaultStrategyForContainer(selectedContainer));

  const parsedImage = selectedContainer
    ? parseDockerImage(selectedContainer.image)
    : null;

  const effectiveName =
    name.trim() ||
    (kind === "systemd"
      ? effectiveUnitName.replace(/\.service$/, "")
      : selectedContainer?.labels["com.docker.compose.service"] ||
        selectedContainer?.name ||
        "");

  const labelValue =
    selectedContainer?.labels["pipkerops.resource-id"] || draftLabel;

  const params =
    kind === "systemd"
      ? {
          nodeId,
          strategy: "systemd",
          unitName: effectiveUnitName,
          ...(resource && { resourceId: resource.id }),
        }
      : {
          nodeId,
          containerId: effectiveContainerId,
          strategy,
          ...(strategy === "image"
            ? {
                imageName: parsedImage?.imageName || undefined,
                imageTag: lockTag ? parsedImage?.imageTag ?? null : null,
              }
            : {}),
          ...(resource && { resourceId: resource.id }),
        };

  const canSubmit =
    !!nodeId &&
    !!effectiveName &&
    (kind === "systemd" ? !!effectiveUnitName : !!selectedContainer) &&
    !preview?.duplicates.length &&
    preview?.identification !== "CONFLICT";

  const nodeName =
    nodes.find((n) => n.id === nodeId)?.name ?? resource?.node.name ?? nodeId;

  return (
    <BusinessDialog
      title={resource ? "调整定位规则与实例" : "登记为长期资源"}
      operation={op}
      onClose={close}
      size="detail"
      formId="register-resource"
      submit={preview ? "确认登记" : "预览匹配"}
      disabled={!canSubmit}
    >
      <form
        id="register-resource"
        className="dialog-fields"
        onSubmit={(e) => {
          e.preventDefault();
          if (!preview) {
            void op.run(async () => {
              const result = await rpc<Preview>("resources.preview", params);
              setPreview(result);
              return null;
            });
          } else {
            op.ask(
              "确认定位规则与登记",
              `资源：${effectiveName}；节点：${nodeName}；规则：${resourceStrategyNames[strategy]} ${locatorText(preview.locator)}；匹配 ${preview.instances.length} 个实例。${strategy === "image" && !lockTag ? "后续拉取新版本镜像并重建容器时将自动衔接（同节点仅允许存在 1 个同镜像实例）。" : strategy === "name" ? "固定名称必须在重建后保持一致。" : "后续仅按此规则精确匹配，不自动切换策略。"}`,
              async () => {
                const payload = {
                  ...params,
                  ...Object.fromEntries(
                    Object.entries(preview.locator).filter(
                      ([key, value]) =>
                        value !== null &&
                        key !== "type" &&
                        key !== "locatorKey",
                    ),
                  ),
                  ...(strategy === "image" && !lockTag
                    ? { imageTag: null }
                    : {}),
                  name: effectiveName,
                  confirmed: true,
                  persistenceConfirmed: persistent,
                };
                const result = await rpc<ResourceData>(
                  resource ? "resources.rebind" : "resources.register",
                  payload,
                );
                saved(result);
                return result;
              },
            );
          }
        }}
      >
        <fieldset
          disabled={op.busy}
          className="dialog-fields"
          onChange={() => {
            setPreview(null);
            op.clear();
          }}
        >
          <div className="form-grid">
            <label>
              资源名称
              <Input
                required
                maxLength={100}
                placeholder="例如：核心 API 服务"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label>
              所属节点
              {resource ? (
                <Input readOnly value={nodeName} />
              ) : (
                <NativeSelect
                  required
                  value={nodeId}
                  onChange={(e) => {
                    setNodeId(e.target.value);
                    setContainerId("");
                    setUnitName("");
                    setStrategyOverride(null);
                  }}
                >
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name}
                    </option>
                  ))}
                </NativeSelect>
              )}
            </label>
            <label>
              资源分类
              <NativeSelect
                value={kind}
                disabled={!!resource && resource.strategy !== "unconfirmed"}
                onChange={(e) => {
                  const nextKind = e.target.value as "docker" | "systemd";
                  setKind(nextKind);
                  setInstanceFilter("");
                  setStrategyOverride(null);
                }}
              >
                <option value="docker">Docker 容器 / Compose 服务</option>
                <option value="systemd">systemd 系统服务</option>
              </NativeSelect>
            </label>
            <label>
              过滤候选{kind === "systemd" ? "服务" : "容器"}
              <Input
                placeholder={
                  kind === "systemd"
                    ? "搜索单元名称或描述"
                    : "搜索容器名、镜像或 Compose 项目"
                }
                value={instanceFilter}
                onChange={(e) => setInstanceFilter(e.target.value)}
              />
            </label>
          </div>
          {kind === "docker" ? (
            <div className="form-grid">
              <label>
                当前容器
                <NativeSelect
                  required
                  value={effectiveContainerId}
                  onChange={(e) => {
                    setContainerId(e.target.value);
                    setStrategyOverride(null);
                  }}
                >
                  <option value="">选择当前真实容器</option>
                  {filteredContainers.map((c) => (
                    <option value={c.id} key={c.id}>
                      {c.name} · {c.image} · {c.id.slice(0, 12)}
                    </option>
                  ))}
                </NativeSelect>
              </label>
              <label>
                定位策略
                <NativeSelect
                  value={strategy}
                  onChange={(e) => setStrategyOverride(e.target.value)}
                >
                  <option value="image">
                    按镜像名称匹配（支持升级自动衔接）
                  </option>
                  <option value="compose">
                    Compose 节点 / 项目 / 服务（允许多副本）
                  </option>
                  <option value="name">固定容器名（重建须保持同名）</option>
                  <option value="label">
                    自定义资源标签（必须写入部署配置）
                  </option>
                </NativeSelect>
              </label>
            </div>
          ) : (
            <label>
              systemd 服务单元
              <NativeSelect
                required
                value={effectiveUnitName}
                onChange={(e) => setUnitName(e.target.value)}
              >
                <option value="">选择节点 systemd 服务单元</option>
                {filteredServices.map((s) => (
                  <option value={s.name} key={s.name}>
                    {s.name} · {s.activeState}/{s.subState}
                    {s.unitFileState ? ` (${s.unitFileState})` : ""}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
        </fieldset>

        {kind === "docker" ? (
          <QueryState
            loading={containers.isLoading}
            error={containers.error}
            retry={() => void containers.mutate()}
          >
            {selectedContainer && (
              <p className="muted">
                当前实例：<code>{selectedContainer.id.slice(0, 12)}</code> ·{" "}
                {selectedContainer.name} ·{" "}
                <code>{selectedContainer.image}</code> ·{" "}
                <Status value={selectedContainer.state} />
              </p>
            )}
          </QueryState>
        ) : (
          <QueryState
            loading={systemdServices.isLoading}
            error={systemdServices.error}
            retry={() => void systemdServices.mutate()}
          >
            {selectedService && (
              <p className="muted">
                当前单元：<code>{selectedService.name}</code> ·{" "}
                <Status value={selectedService.activeState} /> · 自启：
                {selectedService.unitFileState || "未知"}
                {selectedService.description
                  ? ` · ${selectedService.description}`
                  : ""}
              </p>
            )}
          </QueryState>
        )}

        {kind === "docker" && strategy === "image" && parsedImage && (
          <section className="resource-detail-stack">
            <p className="muted">
              规范化镜像仓库：<code>{parsedImage.imageName || "未识别"}</code>
              ；当前 Tag：<code>{parsedImage.imageTag ?? "无"}</code>
              。同节点仅允许存在 1 个匹配实例，出现多实例时将标为冲突并禁用直接操作。
            </p>
            <label>
              <Checkbox
                checked={lockTag}
                onChange={(e) => {
                  setLockTag(e.target.checked);
                  setPreview(null);
                  op.clear();
                }}
              />
              锁定当前镜像 Tag（仅匹配{" "}
              <code>{parsedImage.imageTag ?? "latest"}</code>
              ；不勾选则在拉取新版本镜像并重建容器后自动衔接）
            </label>
          </section>
        )}

        {kind === "docker" && strategy === "compose" && (
          <p className="muted">
            项目：
            {selectedContainer?.labels["com.docker.compose.project"] ||
              "未发现项目标签"}
            ；服务：
            {selectedContainer?.labels["com.docker.compose.service"] ||
              "未发现服务标签"}
            。定位整个 Compose 服务，允许多个副本。
          </p>
        )}

        {kind === "docker" && strategy === "name" && (
          <p className="muted">
            仅按此节点的完整容器名精确匹配。重建时必须保留相同名称；改名后资源进入缺失/待确认状态。
          </p>
        )}

        {kind === "docker" && strategy === "label" && (
          <section className="resource-detail-stack">
            <p className="muted">
              请将以下标签写入实际 Compose 或 docker run
              脚本并审查。当前容器必须已携带该标签后才能登记；平台不会自动修改部署配置。
            </p>
            <pre className="code-block">{`# Compose 服务下\nlabels:\n  pipkerops.resource-id: "${labelValue}"\n\n# docker run 参数\n--label pipkerops.resource-id=${labelValue}`}</pre>
            <label>
              <Checkbox
                checked={persistent}
                onChange={(e) => {
                  setPersistent(e.target.checked);
                  setPreview(null);
                  op.clear();
                }}
              />
              我已确认标签保存在实际部署配置中，重建时继续携带
            </label>
          </section>
        )}

        {preview && (
          <section className="resource-preview-box" aria-live="polite">
            <h3>匹配预览</h3>
            <p>
              <code>{locatorText(preview.locator)}</code> ·{" "}
              <Status value={preview.identification} /> ·{" "}
              {preview.instances.length} 个候选实例
            </p>
            {preview.instances.map((inst) => (
              <p key={inst.id}>
                {inst.name} · <code>{inst.id}</code>
              </p>
            ))}
            {preview.duplicates.map((d) => (
              <p key={d.id} role="alert" className="error-text">
                已登记同一逻辑资源：
                <Button variant="link" asChild>
                  <Link href={`/resources/${d.id}`}>{d.name}</Link>
                </Button>
                ，请直接管理或关联该资源。
              </p>
            ))}
          </section>
        )}
      </form>
    </BusinessDialog>
  );
}
