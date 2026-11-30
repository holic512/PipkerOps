import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { dockerContainerSchema } from "../src/lib/docker-contracts";
import {
  locatorForContainer,
  locatorForSystemd,
  matchResource,
  matchSystemdResource,
  parseDockerImage,
} from "../src/lib/resource-discovery";
import {
  resourceMethodSchemas,
  systemdUnitSchema,
} from "../src/lib/resource-contracts";
import { mutation } from "../src/lib/services/contracts";

const container = (
  id: string,
  name: string,
  labels: Record<string, string> = {},
  image = "nginx:alpine",
) =>
  dockerContainerSchema.parse({
    id,
    name,
    image,
    state: "running",
    status: "Up",
    ports: null,
    createdAt: null,
    labels,
  });

test("parseDockerImage 正确规范化官方镜像、带端口仓库、摘要与 Tag", () => {
  assert.deepEqual(parseDockerImage("nginx"), {
    imageName: "nginx",
    imageTag: "latest",
  });
  assert.deepEqual(parseDockerImage("nginx:1.27"), {
    imageName: "nginx",
    imageTag: "1.27",
  });
  assert.deepEqual(parseDockerImage("docker.io/library/nginx:1.27"), {
    imageName: "nginx",
    imageTag: "1.27",
  });
  assert.deepEqual(parseDockerImage("index.docker.io/library/nginx:latest"), {
    imageName: "nginx",
    imageTag: "latest",
  });
  assert.deepEqual(parseDockerImage("docker.io/myorg/api:v2"), {
    imageName: "myorg/api",
    imageTag: "v2",
  });
  assert.deepEqual(parseDockerImage("localhost:5000/org/app:1.2"), {
    imageName: "localhost:5000/org/app",
    imageTag: "1.2",
  });
  assert.deepEqual(parseDockerImage("localhost:5000/org/app"), {
    imageName: "localhost:5000/org/app",
    imageTag: "latest",
  });
  assert.deepEqual(
    parseDockerImage("ghcr.io/org/api:v1.2@sha256:abcdef012345"),
    {
      imageName: "ghcr.io/org/api",
      imageTag: "v1.2",
    },
  );
  assert.deepEqual(parseDockerImage("ghcr.io/org/api@sha256:abcdef012345"), {
    imageName: "ghcr.io/org/api",
    imageTag: null,
  });
  assert.deepEqual(parseDockerImage("sha256:deadbeef"), {
    imageName: "sha256:deadbeef",
    imageTag: null,
  });
});

test("image 策略支持忽略 Tag 自动衔接升级、可选锁定 Tag 及多实例冲突拦截", () => {
  const v1 = container("a", "web-1", {}, "docker.io/library/nginx:1.26");
  const unpinned = locatorForContainer("image", v1);
  assert.equal(unpinned.imageName, "nginx");
  assert.equal(unpinned.imageTag, null);
  assert.equal(unpinned.locatorKey, JSON.stringify(["image", "nginx", "*"]));

  const v2 = container("b", "web-2", {}, "nginx:1.27-alpine");
  const upgraded = matchResource(unpinned, [v2]);
  assert.equal(upgraded.identification, "LOCATED");
  assert.deepEqual(
    upgraded.instances.map((item) => item.id),
    ["b"],
  );

  const conflict = matchResource(unpinned, [v1, v2]);
  assert.equal(conflict.identification, "CONFLICT");

  const pinned = locatorForContainer("image", v1, { imageTag: "1.26" });
  assert.equal(pinned.imageTag, "1.26");
  assert.equal(matchResource(pinned, [v1]).identification, "LOCATED");
  assert.equal(matchResource(pinned, [v2]).identification, "MISSING");
});

test("systemd 定位与状态映射覆盖运行、失败、过渡、停止、缺失与模板单元", () => {
  const loc = locatorForSystemd("worker@1.service");
  assert.equal(loc.type, "systemd");
  assert.equal(loc.strategy, "systemd");
  assert.equal(loc.unitName, "worker@1.service");
  assert.equal(loc.locatorKey, JSON.stringify(["systemd", "worker@1.service"]));

  const unit = (
    activeState: string,
    overrides: Partial<{ loadState: string; exitCode: number }> = {},
  ) =>
    systemdUnitSchema.parse({
      name: "worker@1.service",
      loadState: overrides.loadState ?? "loaded",
      activeState,
      subState: activeState === "active" ? "running" : "dead",
      unitFileState: "enabled",
      description: "Worker",
      ...(overrides.exitCode !== undefined
        ? { exitCode: overrides.exitCode }
        : {}),
    });

  assert.deepEqual(
    [
      matchSystemdResource(loc, [unit("active")]).runtimeState,
      matchSystemdResource(loc, [unit("failed")]).runtimeState,
      matchSystemdResource(loc, [unit("inactive", { exitCode: 2 })])
        .runtimeState,
      matchSystemdResource(loc, [unit("activating")]).runtimeState,
      matchSystemdResource(loc, [unit("reloading")]).runtimeState,
      matchSystemdResource(loc, [unit("deactivating")]).runtimeState,
      matchSystemdResource(loc, [unit("inactive")]).runtimeState,
      matchSystemdResource(loc, [unit("inactive", { loadState: "not-found" })])
        .identification,
      matchSystemdResource(loc, []).identification,
    ],
    [
      "RUNNING",
      "FAILED",
      "FAILED",
      "PARTIAL",
      "PARTIAL",
      "PARTIAL",
      "STOPPED",
      "MISSING",
      "MISSING",
    ],
  );
  assert.equal(
    matchSystemdResource(loc, [unit("inactive", { loadState: "not-found" })])
      .runtimeState,
    "UNKNOWN",
  );
  assert.equal(mutation("resources.operations"), false);
  assert.equal(mutation("resources.systemdList"), false);
});

test("明确定位规则跨实例更新且不按相似名称或备用规则猜测", () => {
  const a = container("a", "api", {
    "pipkerops.resource-id": "deployment-stable-label",
  });
  const label = locatorForContainer("label", a);
  const b = container("b", "api", a.labels);
  assert.deepEqual(
    matchResource(label, [b]).instances.map((item) => item.id),
    ["b"],
  );
  const lost = container("b", "api");
  assert.equal(matchResource(label, [lost]).identification, "MISSING");
  assert.equal(
    matchResource(label, [b, container("c", "api-2", b.labels)]).identification,
    "CONFLICT",
  );
  assert.equal(
    matchResource(locatorForContainer("name", a), [container("b", "api-new")])
      .identification,
    "MISSING",
  );
});

test("Compose 资源按完整项目和服务标签匹配多个副本", () => {
  const labels = {
    "com.docker.compose.project": "site",
    "com.docker.compose.service": "api",
  };
  const a = container("a", "site-api-1", labels);
  const b = container("b", "site-api-2", labels);
  const other = container("c", "site-web-1", {
    ...labels,
    "com.docker.compose.service": "web",
  });
  const matched = matchResource(locatorForContainer("compose", a), [
    other,
    b,
    a,
  ]);
  assert.equal(matched.identification, "LOCATED");
  assert.equal(matched.runtimeState, "RUNNING");
  assert.deepEqual(
    matched.instances.map((item) => item.id),
    ["a", "b"],
  );
});

test("登记与重新指定必须明确确认，支持 systemd 模板单元并校验资源ID", () => {
  assert.equal(
    resourceMethodSchemas["resources.register"].safeParse({
      nodeId: "n",
      containerId: "a",
      name: "api",
      strategy: "name",
    }).success,
    false,
  );
  assert.equal(
    resourceMethodSchemas["resources.get"].safeParse({
      resourceId: "container-a",
    }).success,
    false,
  );
  assert.equal(
    resourceMethodSchemas["resources.logs"].safeParse({
      resourceId: "a2c53087-d2e7-4c32-a54b-2745661f0e3a",
      expectedInstanceId: "worker@1.service",
    }).success,
    true,
  );
  assert.equal(
    resourceMethodSchemas["resources.register"].safeParse({
      nodeId: "n",
      name: "worker",
      strategy: "systemd",
      unitName: "worker@1.service",
      confirmed: true,
    }).success,
    true,
  );
});

test("资源迁移与 202611290001_resource_image_and_systemd 在 PGlite 中完整回放并兼容旧记录", async () => {
  const pg = new PGlite();
  try {
    const root = new URL("../prisma/migrations/", import.meta.url);
    const target = "202611040001_stable_resources";
    const imageAndSystemd = "202611290001_resource_image_and_systemd";
    const names = (await readdir(root))
      .filter((name) => /^\d/.test(name))
      .sort();
    for (const name of names.filter((name) => name < target))
      await pg.exec(
        await readFile(new URL(`${name}/migration.sql`, root), "utf8"),
      );
    await pg.exec(`
      INSERT INTO "Node" (id,name,"updatedAt") VALUES ('n','node',now());
      INSERT INTO "Application" (id,name,"updatedAt") VALUES ('app-a','A',now()),('app-b','B',now());
      INSERT INTO "Deployment" (id,"applicationId","nodeId",name,type,target,"updatedAt") VALUES
      ('a','app-a','n','api','docker','container-a',now()),
      ('b','app-b','n','shared-api','docker','container-a',now()),
      ('c','app-a','n','unresolved','docker','container-other',now());
      INSERT INTO "Probe" (id,name,type,target,"applicationId","updatedAt") VALUES ('probe','health','HTTP','http://127.0.0.1','app-a',now());
      INSERT INTO "DockerOperation" (id,method,"nodeId",source,target,"idempotencyKey","requestHash","updatedAt") VALUES ('operation','docker.action','n','WEB','container-a','original','hash',now());
    `);
    await pg.exec(
      await readFile(new URL(`${target}/migration.sql`, root), "utf8"),
    );
    const resources = (
      await pg.query<{
        id: string;
        strategy: string;
        metadata: { legacyTarget: string };
      }>(
        "SELECT id,strategy,metadata FROM \"Resource\" ORDER BY metadata->>'legacyTarget'",
      )
    ).rows;
    assert.equal(resources.length, 2);
    assert.ok(
      resources.every(
        (resource) =>
          /^[a-f0-9-]{36}$/.test(resource.id) &&
          resource.strategy === "unconfirmed",
      ),
    );
    const links = (
      await pg.query<{ resourceId: string; applicationId: string }>(
        'SELECT "resourceId","applicationId" FROM "ApplicationResource" ORDER BY "applicationId"',
      )
    ).rows;
    assert.equal(links.length, 3);
    const shared = resources.find(
      (resource) => resource.metadata.legacyTarget === "container-a",
    )!;
    assert.equal(
      links.filter((link) => link.resourceId === shared.id).length,
      2,
    );
    assert.equal((await pg.query('SELECT * FROM "Probe"')).rows.length, 1);
    assert.equal(
      (
        await pg.query<{ target: string; resourceId: string | null }>(
          'SELECT target,"resourceId" FROM "DockerOperation"',
        )
      ).rows[0].target,
      "container-a",
    );
    await pg.exec("DELETE FROM \"Application\" WHERE id='app-a'");
    assert.equal((await pg.query('SELECT * FROM "Resource"')).rows.length, 2);
    assert.equal(
      (await pg.query('SELECT * FROM "ApplicationResource"')).rows.length,
      1,
    );

    for (const name of names.filter(
      (name) => name > target && name <= imageAndSystemd,
    ))
      await pg.exec(
        await readFile(new URL(`${name}/migration.sql`, root), "utf8"),
      );

    const legacyAfter = (
      await pg.query<{
        id: string;
        imageName: string | null;
        imageTag: string | null;
        unitName: string | null;
      }>(
        'SELECT id,"imageName","imageTag","unitName" FROM "Resource" ORDER BY id',
      )
    ).rows;
    assert.equal(legacyAfter.length, 2);
    assert.ok(
      legacyAfter.every(
        (row) =>
          row.imageName === null &&
          row.imageTag === null &&
          row.unitName === null,
      ),
    );

    await pg.exec(`
      INSERT INTO "Resource" (id,"nodeId",name,type,strategy,"locatorKey","imageName","imageTag","unitName","updatedAt") VALUES
      ('11111111-1111-4111-8111-111111111111','n','nginx','docker','image','["image","nginx","*"]','nginx',NULL,NULL,now()),
      ('22222222-2222-4222-8222-222222222222','n','nginx-svc','systemd','systemd','["systemd","nginx.service"]',NULL,NULL,'nginx.service',now());
    `);
    const newRows = (
      await pg.query<{
        id: string;
        imageName: string | null;
        unitName: string | null;
      }>(
        'SELECT id,"imageName","unitName" FROM "Resource" WHERE "imageName" IS NOT NULL OR "unitName" IS NOT NULL ORDER BY id',
      )
    ).rows;
    assert.equal(newRows.length, 2);
    assert.equal(newRows[0].imageName, "nginx");
    assert.equal(newRows[1].unitName, "nginx.service");
  } finally {
    await pg.close();
  }
});
