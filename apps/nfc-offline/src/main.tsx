import { useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import "../../tablet/src/app/globals.css";
import "./offline.css";
import { NfcWorkbench } from "../../tablet/src/components/nfc-workbench";
import type { NfcSource } from "../../tablet/src/lib/nfc-source";
import { loadPinyinDict, setPinyinDictSource } from "../../tablet/src/lib/pinyin";
import { AgentLink } from "./agent";

const PRELOAD_MS = 800;
const THEME_KEY = "nfcOffline.theme";
type Theme = "dark" | "light";

const readTheme = (): Theme => {
  try {
    return window.localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
};

const applyTheme = (theme: Theme) => {
  document.documentElement.dataset.theme = theme;
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // 存不了就只在这次打开期间有效
  }
};

setPinyinDictSource(async () => document.getElementById("pinyin-dict")?.textContent ?? "");

const agent = new AgentLink();

function App() {
  const { lastTagUid, linked, state, version, write } = useSyncExternalStore(agent.subscribe, agent.getSnapshot);
  const [theme, setTheme] = useState<Theme>(readTheme);

  const source: NfcSource = {
    ready: linked && state?.reader === "ready",
    notReadyText: linked ? "读卡器异常" : "小助手没有运行",
    presentUid: state?.tag?.uid ?? null,
    lastTagUid,
    version,
    write,
    fetchDetail: agent.fetchDetail,
    edit: agent.edit,
    fetchWrite: agent.fetchWrite,
  };

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyTheme(next);
  };

  return (
    <main className="app-shell">
      <section className="workspace">
        <header className="navbar">
          <div className="navbar-inner offline-bar">
            <span className="nav-crumb-current">NFC 标签</span>
            <span className="offline-spacer" />
            <span className={`st-chip${state?.ipcConnected ? " ok" : ""}`}>
              {state?.ipcConnected ? "工控机已连接" : "离线"}
            </span>
            <button className="nav-back" onClick={toggleTheme} type="button">
              {theme === "dark" ? "亮色" : "暗色"}
            </button>
            <button className="nav-back" onClick={() => agent.quit()} type="button">
              关闭
            </button>
          </div>
        </header>
        <div className="content">
          <div className="content-inner">
            <NfcWorkbench source={source} />
          </div>
        </div>
      </section>
    </main>
  );
}

applyTheme(readTheme());
const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<App />);
  // 词库解析要零点几秒，趁还没人打字先做掉
  window.setTimeout(() => void loadPinyinDict(), PRELOAD_MS);
}
