"use client";

import {
  BootstrapResponseSchema,
  LiveMessageSchema,
  type AuthUser,
  createApiSuccessResponseSchema,
  type BootstrapResponse,
  type ConnectionStatus,
} from "@shearer/contracts";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  clearStoredAuthSession,
  fetchAuthMe,
  getSafeNextPath,
  getStoredAccessToken,
} from "@/lib/auth";
import { resolveHttpBase, resolveWsBase } from "@/lib/api-base";

const BootstrapApiResponseSchema = createApiSuccessResponseSchema(BootstrapResponseSchema);

const fallbackConnection: ConnectionStatus = {
  tabletToIpc: "disconnected",
  hpc: "offline",
  moc: "offline",
  boc: "offline",
  axi: "offline",
  wcr: "offline",
  sgc: "offline",
  bp1: "offline",
  bp2: "offline",
  syncAt: "",
};

const resolveWsUrl = () =>
  // 跟着 HTTP 地址走。以前只认 localhost，平板用 IP 打开时会连到 3000 的前端服务上
  process.env.NEXT_PUBLIC_WS_URL || `${resolveWsBase()}/ws/live`;

const WS_RETRY_MAX_MS = 15_000;

export type AppShellState = {
  bootstrap: BootstrapResponse | null;
  connection: ConnectionStatus;
  now: Date | null;
};

export const formatDate = (value: Date | string | null, withWeekday = false) => {
  if (!value) {
    return "--";
  }

  const date = typeof value === "string" ? new Date(value) : value;

  if (Number.isNaN(date.getTime())) {
    return "--";
  }

  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: withWeekday ? "long" : undefined,
  });
};

export const formatTime = (value: Date | string | null) => {
  if (!value) {
    return "--:--:--";
  }

  const date = typeof value === "string" ? new Date(value) : value;

  if (Number.isNaN(date.getTime())) {
    return "--:--:--";
  }

  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
  });
};

export const useClock = () => {
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    setNow(new Date());

    const timer = window.setInterval(() => {
      setNow(new Date());
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, []);

  return now;
};

export const useAppShellState = (): AppShellState => {
  const now = useClock();
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>(fallbackConnection);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    const loadBootstrap = async () => {
      try {
        const response = await fetch(`${resolveHttpBase()}/api/bootstrap`, {
          signal: controller.signal,
          cache: "no-store",
        });
        const json = await response.json();
        const parsed = BootstrapApiResponseSchema.parse(json);

        if (cancelled) {
          return;
        }

        setBootstrap(parsed.data);
        setConnection(parsed.data.connection);
      } catch {
        if (!cancelled) {
          setBootstrap(null);
          setConnection(fallbackConnection);
        }
      }
    };

    void loadBootstrap();

    let ws: WebSocket | null = null;
    let retryTimer = 0;
    let retryMs = 1_000;

    const openWs = () => {
      ws = new WebSocket(resolveWsUrl());

      ws.onmessage = (event) => {
        retryMs = 1_000;
        try {
          const parsed = LiveMessageSchema.parse(JSON.parse(event.data));
          setConnection(parsed.data);
        } catch {
          setConnection(fallbackConnection);
        }
      };

      // 断了就显示断开，然后一直重连：工控机重启后页面不用手动刷新
      ws.onclose = () => {
        if (cancelled) {
          return;
        }
        setConnection(fallbackConnection);
        retryTimer = window.setTimeout(openWs, retryMs);
        retryMs = Math.min(retryMs * 2, WS_RETRY_MAX_MS);
      };
    };
    openWs();

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  return {
    bootstrap,
    connection,
    now,
  };
};

export type NavBack = {
  /** 返回键上直接写目的地名称，让人点之前就知道会退到哪 */
  label: string;
  onClick: () => void;
};

type AppShellProps = {
  /** 页面名，导航栏面包屑第一段 */
  title: string;
  children: ReactNode;
  shellState?: AppShellState;
  /** 当前页内子视图名，导航栏面包屑第二段；不传表示在页面第一层 */
  viewTitle?: string;
  /** 页内子视图的返回目标；不传表示返回键直接回主页面 */
  back?: NavBack;
  /** 首页自带操作栏；子页面使用公共导航。 */
  home?: boolean;
};

export function AppShell({
  back,
  children,
  home = false,
  title,
  viewTitle,
}: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [authStatus, setAuthStatus] = useState<"checking" | "authenticated" | "redirecting">(
    "checking",
  );
  const [, setCurrentUser] = useState<AuthUser | null>(null);

  useEffect(() => {
    let cancelled = false;
    const nextPath = getSafeNextPath(pathname);
    const accessToken = getStoredAccessToken();

    if (!accessToken) {
      clearStoredAuthSession();
      setAuthStatus("redirecting");
      router.replace(`/login?next=${encodeURIComponent(nextPath)}`);
      return () => {
        cancelled = true;
      };
    }

    // 乐观放行：本地有 token 先直接渲染页面，后台异步校验，
    // 失败才跳登录——避免每次导航都被"正在验证登录状态"卡一拍。
    setAuthStatus("authenticated");
    try {
      const cachedUser = window.sessionStorage.getItem("shearer.auth.user");
      if (cachedUser) {
        setCurrentUser(JSON.parse(cachedUser) as AuthUser);
      }
    } catch {
      // sessionStorage 不可用时忽略，仅影响用户名展示
    }

    const verifySession = async () => {
      try {
        const session = await fetchAuthMe(accessToken);

        if (cancelled || getStoredAccessToken() !== accessToken) {
          return;
        }

        setCurrentUser(session.user);
        try {
          window.sessionStorage.setItem("shearer.auth.user", JSON.stringify(session.user));
        } catch {
          // 忽略存储失败
        }
      } catch {
        if (cancelled) {
          return;
        }

        clearStoredAuthSession();
        setCurrentUser(null);
        setAuthStatus("redirecting");
        router.replace(`/login?next=${encodeURIComponent(nextPath)}`);
      }
    };

    void verifySession();

    return () => {
      cancelled = true;
    };
  }, [pathname, router]);

  if (authStatus !== "authenticated") {
    return (
      <main className="app-shell">
        <section className="workspace auth-check-shell">
          <div className="content">
            <div className="content-inner">
              <div className="empty">
                正在验证登录状态并跳转...
              </div>
            </div>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <section className={home ? "workspace home-workspace" : "workspace"}>
        {!home && (
          // 子页面：固定导航栏，占位不覆盖内容
          // 左=退一层（标签写目的地）· 中=面包屑 · 右=子视图里才出现的主页面直达
          <header className="navbar">
            <div className="navbar-inner">
              {back ? (
                <button className="nav-back" onClick={back.onClick} type="button">
                  <span className="nav-chev">‹</span>
                  {back.label}
                </button>
              ) : (
                <Link className="nav-back" href="/">
                  <span className="nav-chev">‹</span>
                  主页面
                </Link>
              )}

              <div className="nav-crumb">
                <span className={viewTitle ? "nav-crumb-parent" : "nav-crumb-current"}>
                  {title}
                </span>
                {viewTitle ? (
                  <>
                    <span className="nav-crumb-sep">›</span>
                    <span className="nav-crumb-current">{viewTitle}</span>
                  </>
                ) : null}
              </div>

              {back ? (
                <Link className="nav-home" href="/">
                  主页面
                </Link>
              ) : null}
            </div>
          </header>
        )}

        <div className="content">
          <div className="content-inner">{children}</div>
        </div>
      </section>
    </main>
  );
}
