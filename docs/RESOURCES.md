# 节点、长期资源与应用

节点承载运行实例；Resource 使用平台生成并持久保存的 UUID，与容器 ID、镜像和名称无派生关系。ApplicationResource 保存多对多关系，资源可独立存在；解除一个应用或删除应用只移除其引用。Deployment 保留历史目标及探针契约，新容器关联使用资源选择器。

## 界面流程

1. `/resources` 按节点分组折叠展示长期资源，支持搜索、Popover 多维筛选、复选框批量刷新发现/批量关联应用，并可直接在弹窗内登记 Docker 容器、Compose 服务或 systemd 系统服务；`/docker` 容器行与 Compose 项目、`/nodes/:id` 服务/容器表以及 `/system` 均提供快捷跳转登记。
2. 填写资源名，确认节点与分类，选择定位策略（独立容器默认预选镜像匹配，Compose 容器预选 `compose`，已携带标签预选 `label`，systemd 使用单元名），预览匹配实例和重复资源。预览后修改输入需要重新预览，提交时再次验证已预览规则。
3. 应用中心“选择资源”展示资源类型、节点、定位策略与识别状态以关联已登记资源。`/resources/:resourceId` 作为独立详情页，承载摘要卡与 `ViewTabs`（实例与控制 / 关联应用 / 定位规则与操作记录），支持解除关联、编辑名称、重新发现、调整定位规则与安全删除无引用资源。
4. `/resources` 支持按节点、类型、策略、识别状态、运行状态和应用筛选；节点详情、Docker、应用和拓扑均链接 `/resources/:resourceId`。
5. 资源详情选择当前实例后读取标准输出或 `journalctl` 日志、执行启停/重启/删除容器或启停/重载/开机自启 systemd 服务、打开工作台（容器）或 Compose 配置编辑器。确认框列出受影响应用；删除容器实例后仍保留资源和应用关系。

## 定位契约

| 策略        | 精确匹配范围                                                         | 副本与重建约束                                 |
| ----------- | -------------------------------------------------------------------- | ---------------------------------------------- |
| image       | nodeId + 规范化 `imageName` + 可选 `imageTag`（`null` 忽略 Tag）     | 单实例；多匹配触发冲突；拉取新版本重建自动衔接 |
| compose     | nodeId + `com.docker.compose.project` + `com.docker.compose.service` | 一个服务资源可有多个容器；操作必须选择具体实例 |
| label       | nodeId + `pipkerops.resource-id` 完整值                              | 单实例；重复标签产生冲突；部署配置须保存标签   |
| name        | nodeId + 完整容器名                                                  | 用户明确接受名称跟踪；重建须保持名称           |
| systemd     | nodeId + 完整 `unitName`（排除 `not-found`）                         | 单实例 systemd 服务单元；合并加载与单元文件态  |
| unconfirmed | 不匹配                                                               | 历史数据等待用户确认规则                       |

镜像匹配仅作为用户确认的显式策略之一，同样遵循精确匹配与冲突拦截原则；不按相似名称、端口或 IP 匹配，也不自动在策略之间切换。标签值是定位字段，与平台 resourceId 分开保存。标签策略只接受当前实例已实际携带标签且用户确认已写入部署配置的登记。界面生成可复制审查的配置片段；平台不修改实际配置或擅自重建现有业务容器。

```yaml
services:
  api:
    image: your-image:tag
    labels:
      pipkerops.resource-id: "固定部署标签值"
```

独立容器应把 `--label pipkerops.resource-id=固定部署标签值` 保存在实际 `docker run` 脚本里。仅在数据库保存 UUID 不会为容器添加标签。配置由操作者审查保存并在获准的部署中使用；既有无标签容器可明确使用固定名称策略。

## 发现与状态

Docker 发现与 systemd 发现按通道隔离：Docker 通道执行 `docker ps -a --no-trunc` 后逐个 inspect（优先取 `Config.Image` 与 `Config.Labels`），systemd 通道通过 `/v1/systemd/query` 合并 `list-units` 与 `list-unit-files` 并对已匹配受管单元执行 `systemctl show`。任一实例查询失败视为该通道不完整采集，仅将该节点对应通道资源标记为 STALE 并保留旧实例及关联，节点无 Docker 或无 systemd 时互不误报 STALE；旧版 Agent 对 `/v1/systemd/*` 返回 404 时保守标记 systemd 资源为 STALE 并提示升级 Agent。Agent inspect 输出不暴露环境变量。

资源列表每 15 秒查询；每节点最多每 60 秒触发一次完整发现，`lastAttemptedAt` 控制失败重试，`lastDiscoveredAt` 只记录完整成功采集，`lastSeenAt` 记录匹配到实例的时间。节点离线、连接错误或过期数据显示 STALE。操作执行前立即重新发现，不依赖列表缓存。

识别状态 LOCATED / MISSING（缺失、待确认）/ CONFLICT / STALE / UNCONFIRMED 与运行状态 RUNNING / STOPPED / FAILED / PARTIAL / UNKNOWN 分开。退出码非零、dead 或 restarting 为运行失败；业务健康仍依据应用探针。MISSING 保留规则和资源，允许用户重新指定；单实例多匹配禁止操作；Compose 多副本不算冲突。

## 操作、权限与迁移

`resources.*` 契约共用 Web/MCP。资源读取和编辑使用 `resources:read/write`，发现需要 `docker:read`，关联需要 `apps:write`，生命周期继续使用原 Docker 高危权限与确认。新 API Key 可选择资源 scope；旧 key 不自动扩权。删除应用校验所有资源所属节点权限。

资源操作提交 resourceId 与用户确认的 expectedContainerId。执行前解析固定规则，实例变化、过期或冲突均拒绝，要求刷新后重新确认。DockerOperation 保存 resourceId、实际 target 和 resolvedContainerIds，审计记录受影响资源及应用。Compose 操作针对整个项目，记录所有当前项目容器；操作入口的 resourceId 不改变项目整体更新语义。幂等重放首先查询原请求，保留旧摘要兼容和原实例，不重新解析为新容器。终端 ticket 和关闭审计保存 resourceId 与 containerId；已建立会话保持原目标。

迁移 `202611040001_stable_resources` 不修改业务容器。仅相同 node/type/target 的旧部署合并到同一新 UUID，保存 metadata.legacyTarget 并保持旧 Deployment、Probe 和历史操作。由于旧记录没有明确跟踪策略，统一标为待确认；用户从已有资源“重新指定”确认后保留原关联。历史精确目标会参与重复登记提示，避免另建资源丢失原引用。资源不会因发现缺失、解除关联或删除应用而删除。

## 验证入口

- `npm test`：精确规则、Compose 多副本、保守 SQL 迁移及现有回归。
- `node --import tsx --test tests/resources.integration.ts`：独立 PostgreSQL 与 HTTPS Agent 传输夹具，覆盖共享、丢失、冲突、不完整发现、重新指定及权限。
- `npm run test:docker`：独立 PostgreSQL、Redis、Docker-in-Docker 与真实 Agent。实际保存 Compose 标签配置，登记 A、关联两个应用、重建 B，检查身份与关联、旧请求重放以及新操作指向 B；仅清理测试创建的容器。
- `DOCKER_UI_TEST=true npm run test:docker`：上述测试后保留临时页面供浏览器验收；用生成的临时测试会话，不使用用户登录态；结束时向该测试进程发送 SIGINT 自动清理。

## 本次实际验证（2026-11-04）

`npm run lint`、`npm run check`、`npm run db:validate`、生产构建及 Agent 测试通过；`npm test` 82/82，资源 HTTPS/数据库服务集成 1/1，完整 Docker-in-Docker 集成 8/8。Docker 验收实际保存标签配置并重建，验证 containerId 改变、resourceId/双应用引用不变，后续操作指向新实例，旧操作重放保持原实例；也覆盖重建后的裸 Docker 操作资源归属和 Compose 项目实例审计。

隔离浏览器验证登记→预览→确认、资源/应用双向关联与解除、共享操作影响提示、拓扑 resourceId 跳转、亮色桌面、暗色窄屏和键盘焦点；窄屏表格内部滚动，页面无横向溢出。测试仅操作自建隔离资源，未执行现有环境迁移或重建业务容器。依赖现有运行环境的独立 `test:linux` 脚本已适配新关联接口，本次未单独执行；实际 Docker 行为由上述独立 DIND 回归验证。

部署时先执行仓库迁移流程，并配套更新 Agent 至 0.1.4（inspect 增加权威标签字段）。旧 Agent 缺少标签契约会保守显示采集过期，不能据此删除资源。
