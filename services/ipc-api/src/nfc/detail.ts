import type { NfcConnection, NfcTagDetail, NfcTagEvent } from "@shearer/contracts";
import type { NfcStore } from "./store";
import { ndefOf, otherBytes, textOf } from "./text";

const CONNECTIONS = 10;

/** 这些结果说明已经动过标签但没写完，里面的内容靠不住 */
const BROKEN = ["WRITE_FAILED", "VERIFY_FAILED", "INTERRUPTED"];

export const leftBroken = (write: { code: string | null; bytesWritten: number }) =>
  write.code !== null &&
  BROKEN.includes(write.code) &&
  // WRITE_FAILED 可能一个字节都没动（请求不合法、还没开始就拿开）
  (write.code !== "WRITE_FAILED" || write.bytesWritten > 0);

const ms = (iso: string) => Date.parse(iso) || 0;

type Event = ReturnType<NfcStore["tagEventsOf"]>[number];

/**
 * 新的在前。当场碰的按到达顺序（时钟会往回跳，不能信）；
 * 补传的到得晚、发生得早，按发生时间插回去。
 */
const inOrder = (events: Event[]): Event[] => {
  const list = events.filter((event) => !event.replayed);
  for (const event of events.filter((item) => item.replayed).reverse()) {
    const index = list.findIndex((item) => ms(item.seenAt) <= ms(event.seenAt));
    list.splice(index < 0 ? list.length : index, 0, event);
  }
  return list;
};

/** 没碰过这张标签返回 null */
export const tagDetail = (store: NfcStore, uid: string): NfcTagDetail | null => {
  const events = inOrder(store.tagEventsOf(uid, CONNECTIONS * 5));
  const latest = events[0];
  if (!latest) {
    return null;
  }
  const writes = store.finishedWritesOf(uid, CONNECTIONS * 5);

  // 当前内容 = 最后一次读到的，再叠加之后写过的
  let ndef: NfcTagEvent["ndef"] | null = latest.ndef;
  for (const write of writes.filter((item) => item.seq >= latest.seq).reverse()) {
    if (write.code === "OK") {
      ndef = ndefOf(write.records);
    } else if (leftBroken(write)) {
      ndef = null;
    }
  }

  const last = writes[0];
  const incomplete = ndef === null || ndef.state === "empty" || ndef.state === "corrupt";
  const unfinished = last && leftBroken(last) && incomplete ? textOf(last.records) : "";

  // 每次写入归到它发生时的那次连接上
  const live = events.filter((event) => !event.replayed).sort((a, b) => b.seq - a.seq);
  const actions = new Map<string, NfcConnection["action"]>();
  for (const write of writes) {
    const event = live.find((item) => item.seq <= write.seq);
    // writes 是新的在前：同一次连接里写过几回，显示最后一回的结果
    if (!event || actions.has(event.id)) {
      continue;
    }
    if (write.code === "OK") {
      actions.set(event.id, "written");
    } else if (leftBroken(write)) {
      actions.set(event.id, "write_failed");
    }
  }

  return {
    uid,
    chip: latest.chip,
    capacityBytes: latest.capacityBytes,
    writable: latest.writable,
    state: ndef?.state ?? "unknown",
    text: ndef?.state === "ok" ? (ndef.text ?? "") : "",
    otherBytes: ndef?.state === "ok" ? otherBytes(ndef.records) : 0,
    unfinished: unfinished === "" ? null : unfinished,
    connections: events.slice(0, CONNECTIONS).map((event) => ({
      id: event.id,
      tabletId: event.tabletId,
      at: event.seenAt,
      replayed: event.replayed,
      action: actions.get(event.id) ?? "read",
    })),
  };
};
