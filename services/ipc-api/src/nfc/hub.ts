import { randomUUID } from "node:crypto";
import type { WebSocket } from "@fastify/websocket";
import {
  NfcAgentMessageSchema,
  nfcCheckEdit,
  nfcLeftBroken,
  nfcNdefOf,
  nfcReplaceText,
  type NfcEditRefusal,
  type NfcAgentMessage,
  type NfcPushMessage,
  type NfcReaderState,
  type NfcRecord,
  type NfcTablet,
  type NfcTagEvent,
  type NfcWrite,
} from "@shearer/contracts";
import type { NfcStore } from "./store";

type Log = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

type Agent = {
  socket: WebSocket;
  helloAt: number;
  reader: NfcReaderState;
  tag: NfcTagEvent | null;
};

const HELLO_TIMEOUT_MS = 10_000;
/** 小助手每 10 秒 ping 一次，这么久没动静就当它断了 */
const DEAD_MS = 35_000;
/** 重连后这么短时间内又报同一张标签，是标签一直没拿开，不算新碰的 */
const RESEND_WINDOW_MS = 3_000;
/** 平板自己会按 timeoutMs 回结果，再多等这么久还没有就不等了 */
const RESULT_GRACE_MS = 20_000;
/** 改文字时标签本来就贴着，等不了多久 */
const EDIT_TIMEOUT_MS = 10_000;

export class NfcHub {
  private readonly agents = new Map<string, Agent>();
  private readonly subscribers = new Map<string, Set<WebSocket>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** 断线前放在读卡器上的标签 */
  private readonly lastTag = new Map<string, string>();
  private closed = false;

  constructor(
    private readonly store: NfcStore,
    private readonly log: Log,
  ) {
    // 上次退出时没等到结果的命令：小助手重连后会补报，再给它一次机会
    for (const write of store.pendingWrites()) {
      this.armResultTimer(write.commandId, write.timeoutMs);
    }
  }

  close() {
    this.closed = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const agent of this.agents.values()) {
      agent.socket.close(1001);
    }
    for (const sockets of this.subscribers.values()) {
      for (const socket of sockets) {
        socket.close(1001);
      }
    }
  }

  /* ---------------- 小助手 ---------------- */

  attachAgent(socket: WebSocket, tabletId: string) {
    let agent: Agent | null = null;
    let lastSeen = performance.now();

    const watchdog = setInterval(() => {
      if (performance.now() - lastSeen > (agent ? DEAD_MS : HELLO_TIMEOUT_MS)) {
        this.log.warn(`nfc ${tabletId}: no traffic, dropping connection`);
        socket.terminate();
      }
    }, 2_000);

    socket.on("ping", () => {
      lastSeen = performance.now();
    });
    socket.on("error", (error: Error) => this.log.warn(`nfc ${tabletId}: ${error.message}`));
    socket.on("close", () => {
      clearInterval(watchdog);
      if (agent && this.agents.get(tabletId) === agent) {
        this.agents.delete(tabletId);
        this.log.info(`nfc ${tabletId}: offline`);
        this.pushTablet(tabletId);
      }
    });

    socket.on("message", (raw: Buffer, isBinary: boolean) => {
      lastSeen = performance.now();
      if (isBinary || this.closed) {
        return;
      }
      const message = this.parseAgent(socket, tabletId, raw.toString("utf8"));
      if (!message) {
        return;
      }
      if (message.type === "hello") {
        if (message.tabletId !== tabletId) {
          this.log.warn(`nfc ${tabletId}: hello says ${message.tabletId}, refused`);
          socket.close(4403, "tabletId does not match agentKey");
          return;
        }
        const old = this.agents.get(tabletId);
        agent = { socket, helloAt: performance.now(), reader: message.reader.state, tag: null };
        this.agents.set(tabletId, agent);
        if (old && old.socket !== socket) {
          old.socket.terminate();
        }
        this.send(socket, { type: "hello.ack", serverTime: new Date().toISOString() });
        this.log.info(`nfc ${tabletId}: online, agent ${message.agentVersion}`);
        this.pushTablet(tabletId);
        return;
      }
      if (agent && this.agents.get(tabletId) === agent) {
        this.onAgentMessage(tabletId, agent, message);
      }
    });
  }

  private parseAgent(socket: WebSocket, tabletId: string, text: string): NfcAgentMessage | null {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.log.warn(`nfc ${tabletId}: not JSON`);
      return null;
    }
    const parsed = NfcAgentMessageSchema.safeParse(json);
    if (parsed.success) {
      return parsed.data;
    }
    const { type, id } = (json ?? {}) as { type?: unknown; id?: unknown };
    this.log.warn(`nfc ${tabletId}: bad message ${String(type)}: ${parsed.error.issues[0]?.message ?? ""}`);
    // 看不懂也要确认，不然小助手会一直重发，后面的消息全被堵住
    if ((type === "tag.seen" || type === "write.result") && typeof id === "string") {
      this.ack(socket, id);
    }
    return null;
  }

  private onAgentMessage(tabletId: string, agent: Agent, message: NfcAgentMessage) {
    switch (message.type) {
      case "reader.state":
        agent.reader = message.state;
        this.pushTablet(tabletId);
        return;

      case "tag.seen": {
        const event: NfcTagEvent = {
          id: message.id,
          tabletId,
          uid: message.uid,
          chip: message.chip,
          capacityBytes: message.capacityBytes,
          writable: message.writable,
          ndef: message.ndef,
          replayed: message.replayed,
          seenAt: message.ts,
          receivedAt: new Date().toISOString(),
        };
        const stillThere =
          this.lastTag.get(tabletId) === event.uid && performance.now() - agent.helloAt < RESEND_WINDOW_MS;
        const fresh = this.store.addTagEvent(event);      // 先落库，再确认
        this.ack(agent.socket, message.id);
        if (!fresh) {
          return;
        }
        if (event.replayed) {
          this.pushTablet(tabletId);                      // 不弹窗，但让打开着的页面刷新记录
          return;
        }
        agent.tag = event;
        this.lastTag.set(tabletId, event.uid);
        this.pushTablet(tabletId);
        if (!stillThere) {
          this.push(tabletId, { type: "tag", data: event });
        }
        return;
      }

      case "tag.removed":
        agent.tag = null;
        this.lastTag.delete(tabletId);
        this.pushTablet(tabletId);
        return;

      case "write.progress":
        if (this.store.setStage(message.commandId, tabletId, message.stage)) {
          this.pushWrite(message.commandId);
        }
        return;

      case "write.result": {
        const changed = this.store.finishWrite(message.commandId, tabletId, message);
        this.ack(agent.socket, message.id);
        if (changed) {
          this.clearResultTimer(message.commandId);
          if (!message.replayed) {
            this.afterWrite(tabletId, agent, this.store.getWrite(message.commandId)?.uid, message, () =>
              this.store.recordsOf(message.commandId),
            );
          }
          this.pushWrite(message.commandId);
        }
        return;
      }

      case "write.local": {
        const fresh = this.store.addLocalWrite(tabletId, message);
        this.ack(agent.socket, message.id);
        if (fresh) {
          if (!message.replayed) {
            this.afterWrite(tabletId, agent, message.uid, message, () => message.records);
          }
          this.pushTablet(tabletId);                      // 让打开着的页面刷新
        }
        return;
      }

      default:
        return;
    }
  }

  /** 标签没拿开，小助手不会再报一次，这里跟着改 */
  private afterWrite(
    tabletId: string,
    agent: Agent,
    uid: string | undefined,
    result: { code: string; bytesWritten: number },
    records: () => NfcRecord[],
  ) {
    if (!agent.tag || agent.tag.uid !== uid) {
      return;
    }
    if (result.code === "OK") {
      agent.tag = { ...agent.tag, ndef: nfcNdefOf(records()) };
      this.pushTablet(tabletId);
    } else if (nfcLeftBroken(result)) {
      agent.tag = null;                                   // 内容靠不住了，要重新贴一下
      this.lastTag.delete(tabletId);
      this.pushTablet(tabletId);
    }
  }

  private send(socket: WebSocket, fields: Record<string, unknown>) {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ v: 1, id: randomUUID(), ts: new Date().toISOString(), ...fields }));
    }
  }

  private ack(socket: WebSocket, ackId: string) {
    this.send(socket, { type: "ack", ackId });
  }

  /* ---------------- 写标签 ---------------- */

  /** 平板不在线返回 null */
  requestWrite(request: {
    tabletId: string;
    uid: string;
    records: NfcRecord[];
    timeoutMs: number;
    requestedBy: string | null;
  }): NfcWrite | null {
    const agent = this.agents.get(request.tabletId);
    if (!agent || agent.socket.readyState !== agent.socket.OPEN) {
      return null;
    }
    const commandId = randomUUID();
    this.store.addWrite({ commandId, ...request });
    this.armResultTimer(commandId, request.timeoutMs);
    this.send(agent.socket, {
      type: "write.request",
      commandId,
      expectedUid: request.uid,
      records: request.records,
      timeoutMs: request.timeoutMs,
    });
    this.pushWrite(commandId);
    return this.store.getWrite(commandId);
  }

  /** 改标签里的文字。标签必须正贴着，而且内容和改之前看到的一样 */
  editText(request: {
    tabletId: string;
    uid: string;
    base: string;
    text: string;
    requestedBy: string | null;
  }): NfcWrite | "offline" | NfcEditRefusal {
    const agent = this.agents.get(request.tabletId);
    if (!agent) {
      return "offline";
    }
    const refusal = nfcCheckEdit(agent.tag, request.uid, request.base);
    if (refusal || !agent.tag) {
      return refusal ?? "no_tag";
    }
    const { ndef } = agent.tag;
    return (
      this.requestWrite({
        tabletId: request.tabletId,
        uid: request.uid,
        records: nfcReplaceText(ndef, request.text),
        timeoutMs: EDIT_TIMEOUT_MS,
        requestedBy: request.requestedBy,
      }) ?? "offline"
    );
  }

  /** 只是转告平板；真正的结果仍以 write.result 为准（可能已经开始写，取消不了） */
  cancelWrite(commandId: string): NfcWrite | null {
    const write = this.store.getWrite(commandId);
    if (write && write.code === null) {
      const agent = this.agents.get(write.tabletId);
      if (agent) {
        this.send(agent.socket, { type: "write.cancel", commandId });
      }
    }
    return write;
  }

  private armResultTimer(commandId: string, timeoutMs: number) {
    const timer = setTimeout(() => {
      this.timers.delete(commandId);
      const write = this.store.getWrite(commandId);
      if (
        write &&
        this.store.finishWrite(commandId, write.tabletId, {
          code: "NO_RESPONSE",
          message: "no result from tablet",
          bytesWritten: 0,
          writeMs: 0,
        })
      ) {
        this.pushWrite(commandId);
      }
    }, timeoutMs + RESULT_GRACE_MS);
    timer.unref();
    this.timers.set(commandId, timer);
  }

  private clearResultTimer(commandId: string) {
    clearTimeout(this.timers.get(commandId));
    this.timers.delete(commandId);
  }

  /* ---------------- 网页 ---------------- */

  tablet(tabletId: string): NfcTablet {
    const agent = this.agents.get(tabletId);
    return {
      tabletId,
      online: agent !== undefined,
      reader: agent?.reader ?? null,
      tag: agent?.tag ?? null,
    };
  }

  tablets(): NfcTablet[] {
    return this.store.tabletIds().map((id) => this.tablet(id));
  }

  subscribe(socket: WebSocket, tabletId: string) {
    const set = this.subscribers.get(tabletId) ?? new Set<WebSocket>();
    set.add(socket);
    this.subscribers.set(tabletId, set);
    this.sendPush(socket, { type: "tablet", data: this.tablet(tabletId) });
  }

  unsubscribe(socket: WebSocket) {
    for (const [tabletId, set] of this.subscribers) {
      set.delete(socket);
      if (set.size === 0) {
        this.subscribers.delete(tabletId);
      }
    }
  }

  private sendPush(socket: WebSocket, message: NfcPushMessage) {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  private push(tabletId: string, message: NfcPushMessage) {
    for (const socket of this.subscribers.get(tabletId) ?? []) {
      this.sendPush(socket, message);
    }
  }

  private pushTablet(tabletId: string) {
    this.push(tabletId, { type: "tablet", data: this.tablet(tabletId) });
  }

  private pushWrite(commandId: string) {
    const write = this.store.getWrite(commandId);
    if (write) {
      this.push(write.tabletId, { type: "write", data: write });
    }
  }
}
