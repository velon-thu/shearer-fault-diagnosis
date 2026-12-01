"use client";

import {
  NfcPushMessageSchema,
  type NfcTablet,
  type NfcTagEvent,
  type NfcWrite,
} from "@shearer/contracts";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { resolveWsBase } from "@/lib/api-base";
import { getStoredAccessToken } from "@/lib/auth";
import { getStoredTabletId, storeTabletId } from "@/lib/nfc";
import { formatUid } from "@/lib/nfc-text";

type NfcContextValue = {
  /** 本机平板编号；null = 这个浏览器不用 NFC */
  tabletId: string | null;
  setTabletId: (tabletId: string | null) => void;
  /** null = 还没连上工控机 */
  tablet: NfcTablet | null;
  /** 最近一次碰的标签，拿开了也留着 */
  lastTagUid: string | null;
  /** 最近一条写入的进展 */
  write: NfcWrite | null;
};

const NfcContext = createContext<NfcContextValue>({
  tabletId: null,
  setTabletId: () => {},
  tablet: null,
  lastTagUid: null,
  write: null,
});

export const useNfc = () => useContext(NfcContext);

const NFC_PATH = "/nfc";
const MAX_RETRY_MS = 15_000;
/** 登录失效、平板没登记：重试也没用，等换了令牌或平板再连 */
const FATAL_CLOSE_CODES = [4400, 4401, 4404];

const describeContent = (tag: NfcTagEvent) => {
  switch (tag.ndef.state) {
    case "ok":
      return tag.ndef.text ?? "没有文字内容";
    case "empty":
      return "空标签";
    case "unformatted":
      return "未格式化";
    default:
      return "内容损坏";
  }
};

export function NfcProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [tabletId, setTabletIdState] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [tablet, setTablet] = useState<NfcTablet | null>(null);
  const [popup, setPopup] = useState<NfcTagEvent | null>(null);
  const [lastTagUid, setLastTagUid] = useState<string | null>(null);
  const [write, setWrite] = useState<NfcWrite | null>(null);

  useEffect(() => {
    setTabletIdState(getStoredTabletId());
  }, []);

  // 登录和退出都会换页面，跟着页面变化重新取令牌
  useEffect(() => {
    setToken(pathname === "/login" ? null : getStoredAccessToken());
  }, [pathname]);

  const setTabletId = useCallback((next: string | null) => {
    storeTabletId(next);
    setTabletIdState(next);
  }, []);

  useEffect(() => {
    setTablet(null);
    setPopup(null);
    setLastTagUid(null);
    setWrite(null);
    if (!tabletId || !token) {
      return;
    }

    let stopped = false;
    let socket: WebSocket | null = null;
    let retryTimer = 0;
    let retryMs = 1_000;

    const open = () => {
      const ws = new WebSocket(`${resolveWsBase()}/ws/nfc`);
      socket = ws;
      ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", tabletId, token }));
      ws.onmessage = (event) => {
        let json: unknown = null;
        try {
          json = JSON.parse(String(event.data));
        } catch {
          return;
        }
        const parsed = NfcPushMessageSchema.safeParse(json);
        if (!parsed.success) {
          return;
        }
        retryMs = 1_000;
        if (parsed.data.type === "tablet") {
          setTablet(parsed.data.data);
          if (parsed.data.data.tag) {
            setLastTagUid(parsed.data.data.tag.uid);
          }
        } else if (parsed.data.type === "tag") {
          setLastTagUid(parsed.data.data.uid);
          setPopup(parsed.data.data);
        } else {
          setWrite(parsed.data.data);
        }
      };
      ws.onclose = (event) => {
        if (stopped) {
          return;
        }
        setTablet(null);
        if (FATAL_CLOSE_CODES.includes(event.code)) {
          return;
        }
        retryTimer = window.setTimeout(open, retryMs);
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
      };
    };
    open();

    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      socket?.close();
    };
  }, [tabletId, token]);

  // NFC 页自己会显示，不用再弹
  const onNfcPage = pathname === NFC_PATH;
  useEffect(() => {
    if (onNfcPage) {
      setPopup(null);
    }
  }, [onNfcPage]);

  const value = useMemo(
    () => ({ tabletId, setTabletId, tablet, lastTagUid, write }),
    [tabletId, setTabletId, tablet, lastTagUid, write],
  );

  return (
    <NfcContext.Provider value={value}>
      {children}
      {popup && !onNfcPage ? (
        <div className="fc-modal-backdrop" onClick={() => setPopup(null)} role="presentation">
          <div
            aria-label="NFC 标签"
            aria-modal="true"
            className="fc-modal nfc-modal"
            onClick={(event) => event.stopPropagation()}
            role="dialog"
          >
            <div className="nfc-uid">{formatUid(popup.uid)}</div>
            <div className={popup.ndef.state === "ok" ? "nfc-content" : "nfc-content dim"}>
              {describeContent(popup)}
            </div>
            <div className="nfc-modal-actions">
              <button className="fc-modal-close" onClick={() => setPopup(null)} type="button">
                知道了
              </button>
              <Link className="fc-modal-close nfc-primary" href={NFC_PATH}>
                查看
              </Link>
            </div>
          </div>
        </div>
      ) : null}
    </NfcContext.Provider>
  );
}
