# 数据库模型与维护

以 `prisma/schema.prisma` 和 `prisma/migrations/` 为准。PostgreSQL 通过 Prisma 连接，连接串由 `prisma.config.ts` 读取；模型和迁移不包含环境凭据。

运行时 `src/lib/db.ts` 使用 Prisma Client 与 `@prisma/adapter-pg`，底层由 `pg` 建立 PostgreSQL 连接；单容器整合入口 `ops`（及 `backend`）连接池上限为 8，独立开发角色上限为 5，连接超时 5 秒。`prisma.config.ts` 为迁移工具读取同一份 `config/app.conf`，generate/validate 使用不实际连接的占位地址。`prisma generate` 只生成本地客户端，不创建表。业务表、分区及维护函数必须由完整迁移建立；首次可连接的空库仍不能支持登录和业务请求。

本地 `npm run dev` 在启动前自动执行 `db:init`，依次生成客户端、部署迁移、初始化管理员；也可单独执行 `npm run db:init`。`npm run db:check` 是只读诊断工具，检查实际数据库、业务表和迁移记录，不修改数据。服务、账号、目标数据库和配置需提前准备；已有失败迁移需单独排查，不自动重置或清空。生产 `ops` 容器在启动监听前受 PostgreSQL 建议锁保护按 `AUTO_MIGRATE` / `AUTO_BOOTSTRAP` 自动完成迁移与初始管理员创建，不由 Web 请求触发。

## 模块与关系

| 模块     | 主要表                                             | 关键约束                                                                            |
| -------- | -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 身份权限 | User、ApiKey（Session 在 Redis）                              | 角色为 ADMIN/OPERATOR/VIEWER；会话与 Key 只保存摘要，Key 限定 scope、节点及高危操作 |
| 节点接入 | Node（保留旧 EnrollmentToken 历史表） | Agent ID 唯一；保存 HTTPS 地址、公开 CA 和私有凭证文件引用；私钥留在 Agent |
| 节点分类 | NodeFolder、Node.folderId、Node.labels | 文件夹多级嵌套，同级名称唯一；节点仅属一个文件夹，NULL表示根目录；标签为字符串数组 |
| 指标     | MetricSample、MetricHourly、MetricDeviceHourly、MetricMaintenanceState | 原始采样按月分区；CPU/内存及设备小时聚合；持久维护水位                                    |
| 应用拓扑 | Application、Deployment、Dependency                | 应用独立存在；同应用/节点/类型/目标不重复；依赖禁止自引用                           |
| 探针     | Probe、ProbeResult                                 | 来源为空表示主控，否则为指定 Agent；保存 HTTP/TCP 配置、字段映射及执行身份          |
| 任务调度 | Task、TaskLog、Schedule                            | 任务持久化；日志按任务内 sequence 去重；计划保存下次执行时间和创建身份              |
| Docker 直连 | DockerOperation、DockerOperationLog | 独立操作身份、状态和日志；不进入任务队列，日志按操作内 sequence 去重 |
| 告警审计 | AlertRule、Notification、AuditEvent                | 规则仅指向一个节点或探针；通知支持已读；审计关联身份、节点及资源                    |
| 运维资源 | Site、CustomAction                                 | 站点保存域名/上游/配置；动作保存类型、动态参数、节点范围和高危标记                  |

时间列使用 `timestamptz(3)`，API 使用 ISO 8601；分区和聚合边界统一 UTC，界面按用户时区显示。Prisma 的 `cuid()`、`@updatedAt` 由客户端生成，直接 SQL 写入须提供相应字段。

## 身份与任务

- 会话和 API Key 仅存摘要，Key 创建时返回原文。Agent 访问 Key 保存在私有凭证目录，数据库仅保存引用；普通节点响应不返回 Key、私有引用或 CA。
- Key 的 `nodeIds=[]` 表示无节点权限，`["*"]` 才表示全部节点；统一业务层校验角色、scope、节点范围和高危操作。
- 导入接入文件时先校验 Agent HTTPS 证书、调用 Key、协议版本和身份，再保存节点。Ops 主动连接已启用的节点；停用后断开连接并停止分发。重新接入保留原节点 ID、历史与关联资源；旧注册令牌和证书字段仅保留历史，不再用于连接。
- Task、Schedule、Probe 保留创建 Key 的身份 ID。物理删除 Key 不清空身份；调度/分发重新授权，失效任务取消、计划或探针停用，避免退化为用户全权限。
- 任务正常状态为 `QUEUED → DISPATCHED → RUNNING → SUCCEEDED/FAILED`，另有 `CANCELLED` 和结果不明的 `UNKNOWN`。
- 默认任务非幂等且最多尝试一次，数据库 CHECK 禁止非幂等任务多次尝试。非幂等任务失联后等待 Agent journal 对账。
- `idempotencyKey` 全局唯一；业务层将入口、动作、目标和调用者纳入去重身份。Worker/Gateway 在事务中用条件更新或 `FOR UPDATE SKIP LOCKED` 领取并更新租约。
- `TaskLog(taskId,sequence)` 唯一约束支持重连日志去重。审计随任务创建写入事务，日志与审计不保存密码、令牌或完整环境变量。
- `Task.scheduleId`记录准确计划来源，Worker与任务创建、调度游标在同一事务写入；`(scheduleId,createdAt DESC)`用于执行记录查询。删除计划将关联置空，保留任务、日志和CRON来源。迁移前任务保持NULL，不按时间/名称回填。

## 节点分类

`NodeFolder` 的 `parentId` 自关联使用 RESTRICT，节点 `folderId` 使用 SET NULL；业务删除在事务中将直属节点和子文件夹提升到原父级后删除文件夹，不删除节点或监控历史。子文件夹名称与目标位置冲突时返回409，分类和审计均不发生部分写入。业务层拒绝循环移动，数据库额外拒绝直接自引用。

同级名称区分大小写，输入先去首尾空白；`(parentId,name)` 唯一索引覆盖非根目录，部分唯一索引覆盖根目录名称。标签复用 `Node.labels`，输入去首尾空白并去重，每节点最多50个、每个最多120字符。节点更新省略 `folderId` 保留现有归属；重新接入省略分类或标签时保留原值。

分类为管理域共享元数据。ADMIN、OPERATOR可维护；受限Key只见授权节点所在文件夹及祖先，节点移动目标限于这些可见文件夹或根目录；结构修改要求Key具有全节点范围。所有修改复用 `nodes:write`，并与审计事务一同提交。

## 指标与历史

`MetricSample` 按 UTC 月分区，联合主键为 `(id,recordedAt)`；每个分区继承 `(nodeId,recordedAt DESC)` B-tree 和时间 BRIN 索引。初始化创建当月与后两个月分区，DEFAULT 分区承接范围外采样。

节点列表、拓扑和总览的最新采样使用已授权节点ID集合，在SQL中逐节点`LATERAL ... ORDER BY recordedAt DESC LIMIT 1`，只返回每节点至多一条完整payload；无采样保留空数组。不要改回Prisma嵌套关系`take:1`：当前版本实际SQL不含LIMIT，会先传回全部历史再在客户端截取，造成随着采集时间增长的查询延迟。该修复复用已有索引，不增加迁移或限制最新数据的时间范围。

默认保留 30 天原始采样、365 天 CPU/内存小时聚合。`MetricHourly(nodeId,bucketAt)` 保存样本数、均值和峰值，时间列有 BRIN 索引；设备1–48小时详情来自原始数据，更长窗口使用设备小时摘要及未维护原始尾部。

- CPU/内存 1–48 小时查询按请求起点动态分桶，最多 1440 点；长窗口合并小时聚合与原始小时尾部，同桶优先原始聚合，避免重复计数。
- 磁盘、网络和 IO 的详细历史查询为 1–48 小时，按选中设备返回，每个方向最多 720 点。累计字节转换为速率；计数重置或断采样超过 120 秒保留缺口。
- 设备长期查询为49–8760小时，按UTC小时对齐，最多约720桶/方向；每个桶出现任一不可靠计数区间即返回null，完整缺失小时不填零。磁盘按样本均值，网络/IO按字节差总和/有效秒数汇总，不平均各段速率。
- Linux网络身份为boot_id/ifindex/MAC，块设备为boot_id/diskseq。查询仍按网络名、IO名、挂载点选择设备；身份变化、累计值回退和>120秒断采样切断速率。缺少身份的旧网络/IO记录仅保留缺口，不能从旧数据还原设备世代；分区没有diskseq时同样不猜测。1–48小时保留旧数据兼容行为，已知身份变化仍断开；原始分桶内出现任一非法计数、重置或无效区间则整桶保留null，不能被其余有效片段的平均值掩盖，速率按有效时间加权。

## 后台维护

Worker 在后台调用维护函数：

```sql
SELECT pipkerops_maintain_metrics();
-- 参数为原始天数、小时聚合天数，须满足 1 <= raw <= hourly。
SELECT pipkerops_maintain_metrics(30, 365);
```

维护使用事务级 advisory lock；已有维护任务时立即跳过。`MetricMaintenanceState` 保存已聚合小时边界、成功时间和摘要。同一 UTC 日、相同参数且没有分区阻挡的成功调用会快速跳过。

1. 按持久水位增量聚合已完成小时，并回看 48 小时吸收迟到样本。首次运行或长时间停机先补聚合，再清理；不重算已经清理的不完整旧小时。
2. 按完整 UTC 小时对齐原始过期边界，删除整月过期分区，清理其余原始记录、过期小时聚合和探针结果。任务、日志和审计不自动删除。
3. 补齐当月及后两个月分区。DEFAULT 中已有对应范围记录时保留数据并返回 `blockedPartitions`，由停采维护窗口搬移后重试。
4. 聚合、清理和水位推进在同一事务中提交；失败整体回滚。`removedRawRows` 只统计 DELETE，不包含直接 DROP 分区的行数。

函数锁等待上限 5 秒，Worker 总语句超时 5 分钟；失败后退避 5 分钟并通知，分区阻挡也会通知。维护独立于任务调度。分区 DDL 会获取锁，生产仍需观察长期维护耗时和采集影响。

## 迁移与恢复

- 部署执行 `prisma migrate deploy`。迁移包含分区、CHECK 和维护函数，不能用 `db push` 替代；无需额外时序数据库或 PostgreSQL 扩展。
- `202610300001_schedule_task_history`仅新增可空计划关联、查询索引和SET NULL外键，不删除历史数据。升级先迁移，再生成Prisma Client并重启Web/Gateway/Worker；旧Worker在升级前创建的任务仍无关联。大规模Task表建索引的耗时与DDL锁等待需部署前评估，不由开发库结果推定。
- 生产区分迁移与运行角色，限制 Web/Gateway/Worker 总连接数。维护函数需要相应 DDL 权限，未使用 `SECURITY DEFINER` 提权。
- 生产外部数据库连接使用 TLS 或受保护通道，实际凭据只存环境配置。
- `202611020001_agent_pull` 只新增可空 Agent 身份、地址、CA、凭证引用和部署目录字段；不删除旧接入记录。已有节点需重新导入接入文件，迁移不自动创建凭证。
- `202611020002_node_folders` 新增NodeFolder表和可空Node.folderId；已有节点初始位于根目录，现有标签、凭证、关联和历史保留。升级须先执行迁移，再生成客户端并重启Ops服务。
- 备份包含表、枚举、分区、函数、数据及节点连接凭证；恢复到空目标后检查迁移、业务资源和 `UNKNOWN` 任务，见 [部署与恢复](DEPLOYMENT.md)。

## 验证范围

已有验证包含 Prisma schema 校验、隔离 PGlite 全部迁移与数据行为、实际 PostgreSQL 迁移，以及 Compose 备份恢复。运行方式：

```sh
npm run db:validate
npm test
npm run test:database
```

`npm test` 覆盖历史窗口、设备隔离/速率断点、水位、迟到回看、停机补偿、事务回滚和 DEFAULT 分区阻挡。`test:database` 使用一次性本机 PostgreSQL 17 容器，不读取 `.env`，覆盖 advisory lock、约 5 秒 DDL 锁等待及 `55P03` 回滚、`SKIP LOCKED` 并发领取。

10–50 节点长期负载、磁盘增长及生产灾备仍需部署验收，见 [开发与验收](DEVELOPMENT.md)。

## 设备长期聚合迁移与规模

迁移 `202610290006_device_hourly` 增加 `MetricDeviceHourly`、独立 `deviceAggregatedThrough` 水位，并替换维护函数。运行迁移本身不执行历史清理；下一次维护先从尚存原始范围回填设备摘要，再按已有策略清理，与CPU摘要、水位和分区维护同事务提交。设备版本标志让升级当天也会运行，不被当日成功快捷返回跳过。独立水位避免沿用CPU水位漏掉首次设备回填；48小时回看吸收迟到数据，已清理小时不被稀疏迟到样本覆盖。默认设备摘要保留365天，原始30天，继续使用现有PostgreSQL，无额外数据库。

每个节点每小时行数为 `挂载点数 + 2×网卡数 + 2×IO设备数`，只保存有采样的设备方向。例如8挂载点、4网卡、8IO设备为32行/节点小时，50节点一年约1402万行（50×32×24×365）；这是行数估算，实际字节、索引开销、维护扫描与长期查询延迟需部署测量，不由单节点测试外推。主键按节点/类型/设备/方向/小时定位，小时列BRIN用于过期清理；设备选择和长查询不返回完整payload。

`pipkerops_device_hours` 是维护及查询尾部共用SQL函数。摘要保存样本数、缺口数和加权分子/分母；分母为0的计数小时返回null。长查询重算水位回看范围内的实际原始尾部，同设备同小时优先尾部，避免双计数。小时内任何计数缺口会让该长窗口桶保留null，因此短窗口可能有可见片段而长窗口保守显示缺口。

本轮隔离PGlite真实SQL覆盖加权、重置、身份替换、断采样、旧数据无身份、非法计数、尾部去重、迟到回看、>原始保留期停机补偿、过期清理和失败事务回滚。独立PostgreSQL17测试通过全部迁移、真实聚合、尾部/一年查询及原有并发与锁超时检查；单节点小夹具查询低于2秒，只是测试门槛，不是容量SLA。

## 可复现设备历史SQL规模检查

`npm run test:history-capacity` 复用一次性PostgreSQL17容器与全部迁移，不读取 `.env`。测试容器数据目录使用上限2GiB的tmpfs，结束校验本次标签后删除容器/卷和随机凭据文件；普通 `test:database` 仍使用256MiB上限。

2026-10-29，PostgreSQL17.11：SQL构造50节点×30天×每小时32设备方向，共1,152,000条摘要；另构造每节点1小时加15秒基线的原始尾部，共12,050条。九个组合覆盖磁盘/网络/IO和7天/30天/365天窗口，校验设备选择、确定的加权值、每方向至多720桶、维护前后完整结果一致及无重复摘要。

| 项目 | 本次实测 |
| --- | --- |
| 摘要表含索引占用 | 维护前231,948,288字节，维护后232,374,272字节 |
| 原始分区含索引占用 | 26,681,344字节 |
| 九个组合单次查询 | 维护前12–51ms，维护后13–51ms |
| 本次维护 | 1,240ms，更新3,200条设备小时摘要，摘要总数仍1,152,000 |
| 套件 | 6项通过，总耗时约18.5秒 |

这些是本机内存文件系统上的单次观测，未测试30天完整原始采样、更没有填满365天摘要；365天请求只覆盖已有30天数据。不能据此推断生产磁盘延迟、全年满量查询或50节点长期持续采集表现。此前全年约1,402万行仍是算术估算，生产容量验收保持待完成。

## Docker 操作日志

`DockerOperation` 保存方法、节点、操作者/Key身份、来源、目标、生命周期动作、全局唯一幂等键及请求摘要、执行状态/时间、有限输出、错误和结果；不保存 Compose YAML。`DockerOperationLog(operationId,sequence)` 唯一约束去重重连输出。写入意图仅用于追踪直接请求，没有领取、租约、重试或 Worker 调度。开始和完成关联 AuditEvent。旧 Task/TaskLog/Schedule 模型保持兼容。迁移 `202611030001_docker_operations` 仅新增类型和表，不修改历史任务。

## Redis Session 与新版指标存储

迁移 `202611060001_redis_sessions` 删除旧 Session 表，所有旧登录失效。Session 和实时缓存不进入系统备份；恢复清理 pko:* 后必须重新登录。用户、角色、API Key、任务与审计仍是 PostgreSQL 持久事实。

迁移 `202611060002_node_telemetry` 将 CPU/内存及小时均值/峰值改为可空，新增 NodeTelemetry（每节点/分类一条当前快照）、TelemetrySample（每节点约15秒一条数值数组）、TelemetryHourly（节点/指标/设备/UTC小时摘要）和 TelemetryMaintenance（水位）。新原始样本不重复进程/端口/服务清单；兼容查询按需合并当前清单。原有 MetricSample 分区与设备小时函数保留。

Worker 在同一维护事务调用 pipkerops_maintain_telemetry，再执行原指标维护。新函数使用独立 advisory lock、水位与48小时回看，先聚合后清理，保留原始30天、小时365天；显式 null 计入 gapCount，小时数据重复维护通过主键更新去重。新表采用节点/时间主键和时间 BRIN 索引。容量应分别测量两类样本的实际字节，不能只用行数推断磁盘占用。
