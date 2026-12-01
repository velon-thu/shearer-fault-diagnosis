/**
 * 和本机小助手说话。窗口程序（host/nfc-offline.py）只管在页面和小助手的
 * Unix socket 之间搬运整行 JSON，规则都在这里和共用代码里。
 */
import type { NfcTagDetail, NfcTagEvent, NfcWrite } from "../../../packages/contracts/src/nfc";
import {
  nfcCheckEdit,
  nfcLeftBroken,
  nfcNdefOf,
  nfcReplaceText,
  nfcTagDetail,
  type NfcEditRefusal,
  type NfcSeenItem,
  type NfcWriteItem,
} from "../../../packages/contracts/src/nfc-logic";
import { NfcRefusedError } from "../../tablet/src/lib/nfc-source";

type Tag = Pick<NfcTagEvent, "uid" | "chip" | "capacityBytes" | "writable" | "ndef">;

type StateEvent = {
  ev: "state";
  tabletId: string;
  reader: "ready" | "missing" | "error";
  ipcConnected: boolean;
  tag: Tag | null;
};

type WriteEvent = {
  ev: "write";
  commandId: string;
  uid: string | null;
  stage?: NfcWrite["stage"];
  code?: NfcWrite["code"];
  message?: string;
  bytesWritten?: number;
  writeMs?: number;
};

type HistoryItem =
  | ({ k: "seen"; id: string; at: string } & Tag)
  | { k: "write"; id: string; at: string; code: string; bytesWritten: number; records: NfcTagEvent["ndef"]["records"] };

type AgentEvent = StateEvent | WriteEvent | { ev: "history"; uid: string | null; items: HistoryItem[] };

export type Snapshot = {
  /** 和小助手的通道通不通 */
  linked: boolean;
  state: StateEvent | null;
  lastTagUid: string | null;
  write: NfcWrite | null;
  version: number;
};

declare global {
  interface Window {
    nfcHost?: { receive: (line: string) => void; link: (up: boolean) => void };
    webkit?: { messageHandlers?: { nfc?: { postMessage: (text: string) => void } } };
  }
}

const REFUSALS: Record<NfcEditRefusal, string> = {
  no_tag: "NFC_TAG_NOT_PRESENT",
  read_only: "NFC_TAG_READONLY",
  changed: "NFC_TAG_CHANGED",
};

const HISTORY_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 10_000;

const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

const now = () => new Date().toISOString();

export class AgentLink {
  private snapshot: Snapshot = { linked: false, state: null, lastTagUid: null, write: null, version: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly waiting = new Map<string, Array<(items: HistoryItem[]) => void>>();
  private readonly writes = new Map<string, NfcWrite>();
  /** 每条写入要写的记录 */
  private readonly records = new Map<string, NfcTagEvent["ndef"]["records"]>();

  constructor() {
    window.nfcHost = {
      receive: (line) => this.receive(line),
      link: (up) => this.link(up),
    };
    this.post({ op: "ready" });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  quit() {
    this.post({ op: "quit" });
  }

  private post(message: unknown) {
    window.webkit?.messageHandlers?.nfc?.postMessage(JSON.stringify(message));
  }

  private update(change: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...change, version: this.snapshot.version + 1 };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private link(up: boolean) {
    if (!up) {
      // 小助手停了：正在等结果的写入不会再有回音
      for (const write of this.writes.values()) {
        if (write.code === null) {
          this.setWrite({ ...write, code: "INTERRUPTED", finishedAt: now() });
        }
      }
      this.update({ linked: false, state: null });
    } else {
      this.update({ linked: true });
    }
  }

  private receive(line: string) {
    const event = JSON.parse(line) as AgentEvent;
    if (event.ev === "state") {
      this.update({ state: event, lastTagUid: event.tag?.uid ?? this.snapshot.lastTagUid });
    } else if (event.ev === "write") {
      const write = this.writes.get(event.commandId);
      if (write) {
        this.afterWrite(event);
        this.setWrite({
          ...write,
          stage: event.stage ?? write.stage,
          code: event.code ?? write.code,
          message: event.message ?? write.message,
          bytesWritten: event.bytesWritten ?? write.bytesWritten,
          writeMs: event.writeMs ?? write.writeMs,
          finishedAt: event.code ? now() : null,
        });
      }
    } else if (event.uid) {
      const resolves = this.waiting.get(event.uid) ?? [];
      this.waiting.delete(event.uid);
      for (const resolve of resolves) {
        resolve(event.items);
      }
    }
  }

  /** 小助手写完还要再读一遍才报新内容，那零点几秒里以刚写的为准 */
  private afterWrite({ commandId, uid, code, bytesWritten }: WriteEvent) {
    const { state } = this.snapshot;
    if (!state?.tag || !code || state.tag.uid !== uid) {
      return;
    }
    if (code === "OK") {
      const ndef = nfcNdefOf(this.records.get(commandId) ?? []);
      this.update({ state: { ...state, tag: { ...state.tag, ndef } } });
    } else if (nfcLeftBroken({ code, bytesWritten: bytesWritten ?? 0 })) {
      this.update({ state: { ...state, tag: null } });
    }
  }

  private setWrite(write: NfcWrite) {
    this.writes.set(write.commandId, write);
    this.update({ write });
  }

  private history(uid: string): Promise<HistoryItem[]> {
    return new Promise((resolve, reject) => {
      const list = this.waiting.get(uid) ?? [];
      list.push(resolve);
      this.waiting.set(uid, list);
      window.setTimeout(() => reject(new Error("history timeout")), HISTORY_TIMEOUT_MS);
      this.post({ op: "history", uid });
    });
  }

  fetchDetail = async (uid: string): Promise<NfcTagDetail> => {
    const seen: NfcSeenItem[] = [];
    const writes: NfcWriteItem[] = [];
    let seq = 0;
    // 文件里就是发生的先后
    for (const item of await this.history(uid)) {
      if (item.k === "seen") {
        const { id, at, chip, capacityBytes, writable, ndef } = item;
        seq += 1;
        seen.push({
          seq, id, chip, capacityBytes, writable, ndef,
          seenAt: at,
          tabletId: this.snapshot.state?.tabletId ?? "",
          replayed: false,
        });
      } else {
        writes.unshift({ seq, code: item.code, bytesWritten: item.bytesWritten, records: item.records, local: true });
      }
    }
    const detail = nfcTagDetail(uid, seen, writes);
    if (!detail) {
      throw new Error("no history");
    }
    return detail;
  };

  edit = async (uid: string, base: string, text: string): Promise<string> => {
    if (!this.snapshot.linked) {
      throw new NfcRefusedError("NFC_TABLET_OFFLINE");
    }
    const tag = this.snapshot.state?.tag ?? null;
    const refusal = nfcCheckEdit(tag, uid, base);
    if (refusal || !tag) {
      throw new NfcRefusedError(REFUSALS[refusal ?? "no_tag"]);
    }
    const commandId = `local-${randomId()}`;
    const records = nfcReplaceText(tag.ndef, text);
    this.records.set(commandId, records);
    this.setWrite({
      commandId, uid,
      tabletId: this.snapshot.state?.tabletId ?? "",
      stage: null,
      code: null,
      message: "",
      requestedAt: now(),
      finishedAt: null,
      bytesWritten: 0,
      writeMs: 0,
    });
    this.post({
      op: "write",
      commandId,
      expectedUid: uid,
      records,
      timeoutMs: WRITE_TIMEOUT_MS,
    });
    return commandId;
  };

  fetchWrite = async (commandId: string): Promise<NfcWrite> => {
    const write = this.writes.get(commandId);
    if (!write) {
      throw new Error("unknown write");
    }
    return write;
  };
}
