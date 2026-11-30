/**
 * @file console.tsx
 * @project PipkerOps
 * @module manage-shell
 * @description 紧凑分组侧栏、双行顶部导航、主题入口、登录状态与模块页面的管理端入口。
 * @logic 路由选择真实业务及系统备份页面，认证失败转登录；文件旧入口归一至远程工作台；标签保留工作台连接及导航。
 * @dependencies React, Next.js, SWR, Lucide
 * @index_tags ui, navigation, console
 * @author holic512
 */
"use client";
import Image from "next/image";
import Link from "next/link";
import logo from "@/assets/logo.png";
import packageInfo from "../../package.json";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  LayoutDashboard,
  Server,
  Boxes,
  Waypoints,
  Activity,
  Container,
  Globe,
  Terminal,
  Command,
  CalendarClock,
  ListChecks,
  Bell,
  KeyRound,
  Archive,
  ScrollText,
  Menu,
  X,
  LogOut,
  ChevronRight,
} from "lucide-react";
import { Button } from "./ui/button";
import { useQuery, useOperation } from "./shared";
import { useSWRConfig } from "swr";
import { Overview, NodeDetail } from "./nodes";
import { Nodes } from "./node-manager";
import { Applications, Probes } from "./applications";
import { Tasks, TaskDetail, Operations, Resources } from "./operations";
import { Topology } from "./topology";
import { Backups } from "./backups";
import { Updates } from "./updates";
import { DockerManagement } from "./docker-manager";
import { ManagedResources } from "./managed-resources";
import { RemoteWorkspace } from "./remote-workspace";
import { ThemeSwitcher } from "./theme-provider";
import { useNodeEvents } from "./node-events";
const nav = [
  {
    group: "集群",
    items: [
      { path: "/", name: "集群总览", icon: LayoutDashboard },
      { path: "/nodes", name: "节点管理", icon: Server },
      { path: "/applications", name: "应用中心", icon: Boxes },
      { path: "/resources", name: "资源管理", icon: Container },
      { path: "/topology", name: "应用拓扑", icon: Waypoints },
      { path: "/probes", name: "多源探针", icon: Activity },
    ],
  },
  {
    group: "运维",
    items: [
      { path: "/docker", name: "Docker / Compose", icon: Container },
      { path: "/sites", name: "站点管理", icon: Globe },
      { path: "/terminal", name: "远程工作台", icon: Terminal },
      { path: "/system", name: "系统运维", icon: Command },
    ],
  },
  {
    group: "自动化",
    items: [
      { path: "/actions", name: "自定义操作", icon: Command },
      { path: "/schedules", name: "定时调度", icon: CalendarClock },
      { path: "/tasks", name: "执行任务", icon: ListChecks },
      { path: "/alerts", name: "告警与通知", icon: Bell },
    ],
  },
  {
    group: "平台",
    items: [
      { path: "/mcp", name: "MCP 与密钥", icon: KeyRound },
      { path: "/updates", name: "版本更新", icon: Archive },
      { path: "/backups", name: "系统备份", icon: Archive },
      { path: "/audit", name: "操作审计", icon: ScrollText },
    ],
  },
];
const items = nav.flatMap((g) => g.items);
export function Console() {
  const pathname = usePathname();
  const path = pathname === "/files" ? "/terminal" : pathname;
  useNodeEvents(path !== "/login");
  const logout = useOperation();
  const { mutate } = useSWRConfig();
  const router = useRouter();
  const [mobile, setMobile] = useState(false);
  const [tabs, setTabs] = useState(path === "/" ? ["/"] : ["/", path]);
  const [previousPath, setPreviousPath] = useState(path);
  const user = useQuery<{ displayName: string; role: string }>(
    path === "/login" ? null : "users.me",
    {},
    0,
  );
  const current = items.find((i) =>
    i.path === "/" ? path === "/" : path.startsWith(i.path),
  );
  useEffect(() => {
    if (pathname === "/files")
      router.replace(`/terminal${window.location.search}`, { scroll: false });
  }, [pathname, router]);
  useEffect(() => {
    if (path !== "/login" && user.error?.status === 401)
      router.replace("/login");
  }, [user.error, router, path]);
  if (previousPath !== path) {
    setPreviousPath(path);
    setTabs((previous) =>
      previous.includes(path)
        ? previous
        : ["/", ...previous.filter((p) => p !== "/"), path].slice(-12),
    );
  }
  if (path === "/login") return null;
  const render = () => {
    if (path === "/") return <Overview />;
    if (path.startsWith("/nodes/"))
      return <NodeDetail id={path.split("/")[2]} />;
    if (path === "/nodes") return <Nodes />;
    if (path === "/applications") return <Applications />;
    if (path === "/resources" || path.startsWith("/resources/"))
      return <ManagedResources key={path} resourceId={path.split("/")[2]} />;
    if (path === "/probes") return <Probes />;
    if (path === "/topology") return <Topology />;
    if (path.startsWith("/tasks/"))
      return <TaskDetail id={path.split("/")[2]} />;
    if (path === "/tasks") return <Tasks />;
    if (path === "/updates") return <Updates />;
    if (path === "/backups") return <Backups />;
    if (path === "/docker") return <DockerManagement />;
    if (path === "/terminal") return null;
    if (path === "/system")
      return <Operations key={path} mode={path.slice(1)} />;
    if (
      [
        "/sites",
        "/actions",
        "/schedules",
        "/alerts",
        "/mcp",
        "/audit",
      ].includes(path)
    )
      return <Resources key={path} mode={path.slice(1)} />;
    return (
      <div className="empty-state">
        <h1>页面不存在</h1>
        <Link href="/">返回总览</Link>
      </div>
    );
  };
  return (
    <div className="console">
      {logout.feedback?.error && logout.ui}
      <a href="#main-content" className="skip-link">
        跳转到主内容
      </a>
      {mobile && (
        <button
          data-ui-native="移动导航遮罩需覆盖视口，保留独立关闭区域"
          className="sidebar-backdrop"
          aria-label="关闭菜单"
          onClick={() => setMobile(false)}
        />
      )}
      <aside
        aria-label="管理导航"
        className={`sidebar ${mobile ? "sidebar-open" : ""}`}
      >
        <Link className="brand" href="/">
          <Image
            src={logo}
            alt=""
            width={32}
            height={32}
            className="brand-logo"
            loading="eager"
          />
          PipkerOps
        </Link>
        <div className="workspace-label">
          <span className="online-dot" />
          集群工作空间
        </div>
        <nav aria-label="主导航">
          {nav.map((group) => (
            <div key={group.group} className="nav-group">
              <div className="nav-label">{group.group}</div>
              {group.items.map((item) => (
                <Link
                  key={item.path}
                  href={item.path}
                  aria-current={
                    current?.path === item.path ? "page" : undefined
                  }
                  className={
                    current?.path === item.path ? "nav-link active" : "nav-link"
                  }
                  onClick={() => setMobile(false)}
                >
                  <item.icon size={18} />
                  <span>{item.name}</span>
                  {current?.path === item.path && <ChevronRight size={14} />}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className="version">PipkerOps {packageInfo.version}</span>
          <span>轻量集群运维</span>
        </div>
      </aside>
      <div className="console-body">
        <header className="topbar">
          <div className="topbar-left">
            <Button
              size="icon"
              variant="ghost"
              className="mobile-toggle"
              aria-label="打开菜单"
              onClick={() => setMobile(true)}
            >
              <Menu size={20} />
            </Button>
            <span className="breadcrumb">
              <span className="breadcrumb-root">工作空间</span>
              <ChevronRight size={14} className="breadcrumb-divider" />
              <strong>{current?.name ?? "详情"}</strong>
            </span>
          </div>
          <div className="topbar-right">
            <ThemeSwitcher />
            <Link href="/alerts" aria-label="告警与通知" className="icon-link">
              <Bell size={19} />
            </Link>
            <span className="user-avatar">
              {user.data?.displayName?.slice(0, 1) ?? "P"}
            </span>
            <span className="user-name">
              {user.data?.displayName ?? "正在连接…"}
            </span>
            <Button
              variant="ghost"
              size="icon"
              aria-label="退出登录"
              disabled={logout.busy}
              onClick={() =>
                void logout.run(async () => {
                  const response = await fetch("/api/auth/logout", {
                    method: "POST",
                  });
                  if (!response.ok) {
                    const error = await response.json();
                    throw new Error(error.error ?? "退出失败，请稍后重试");
                  }
                  await mutate(() => true, undefined, { revalidate: false });
                  router.replace("/login");
                }, "已退出登录")
              }
            >
              <LogOut size={16} />
            </Button>
          </div>
        </header>
        <nav className="tabbar" aria-label="已访问页面">
          {tabs.map((tab) => {
            const label =
              items.find((i) => i.path === tab)?.name ??
              (tab.startsWith("/nodes/")
                ? "节点详情"
                : tab.startsWith("/resources/")
                  ? "资源详情"
                  : "任务详情");
            return (
              <div
                className={tab === path ? "page-tab selected" : "page-tab"}
                key={tab}
              >
                <Link href={tab}>{label}</Link>
                {tab !== "/" && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`关闭${label}标签`}
                    onClick={() => {
                      setTabs((t) => t.filter((v) => v !== tab));
                      if (path === tab) router.push("/");
                    }}
                  >
                    <X size={12} />
                  </Button>
                )}
              </div>
            );
          })}
        </nav>
        <main id="main-content" className="main-content">
          {render()}
          {tabs.includes("/terminal") && (
            <div hidden={path !== "/terminal"}>
              <RemoteWorkspace visible={path === "/terminal"} />
            </div>
          )}
        </main>
        <footer className="console-footer">
          PipkerOps<span>HTTPS 节点连接 · 操作全程留痕</span>
        </footer>
      </div>
    </div>
  );
}
