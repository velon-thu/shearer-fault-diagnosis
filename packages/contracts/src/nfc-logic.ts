/**
 * NFC 标签的共用规则：工控机接口、网页、平板离线软件都用这一份，免得三边行为不一样。
 * 不依赖 Node，浏览器里也能跑。
 */
import type { NfcConnection, NfcRecord, NfcTagDetail, NfcTagEvent } from "./nfc";

type Ndef = NfcTagEvent["ndef"];

/* ---------------- 记录和文字 ---------------- */

const toBytes = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};

const isText = (record: NfcRecord) => record.tnf === 1 && record.type === "T";

/** 一条中文文本记录 */
export const nfcTextRecord = (text: string): NfcRecord => {
  const body = new TextEncoder().encode(`zh${text}`);
  const payload = new Uint8Array(body.length + 1);
  payload[0] = 2;
  payload.set(body, 1);
  return { tnf: 1, type: "T", payloadBase64: toBase64(payload) };
};

/** 第一条文本记录的文字；没有就是空串 */
export const nfcTextOf = (records: NfcRecord[]): string => {
  const record = records.find(isText);
  if (!record) {
    return "";
  }
  const payload = toBytes(record.payloadBase64);
  const status = payload[0] ?? 0;
  // 最高位是 1 表示 UTF-16（大端），别的写卡软件可能用
  const decoder = new TextDecoder((status & 0x80) !== 0 ? "utf-16be" : "utf-8");
  return decoder.decode(payload.subarray(1 + (status & 0x3f)));
};

/** 只换文字，其他记录（网址之类）原样保留；文字为空就去掉那条记录 */
export const nfcReplaceText = (ndef: Ndef, text: string): NfcRecord[] => {
  const records = ndef.state === "ok" ? [...ndef.records] : [];
  const index = records.findIndex(isText);
  const added = text === "" ? [] : [nfcTextRecord(text)];
  if (index >= 0) {
    records.splice(index, 1, ...added);
  } else {
    records.unshift(...added);
  }
  return records;
};

export const nfcNdefOf = (records: NfcRecord[]): Ndef => ({
  state: records.length > 0 ? "ok" : "empty",
  records,
  text: records.some(isText) ? nfcTextOf(records) : null,
});

/** 一条记录在标签上占多少字节 */
const recordBytes = (record: NfcRecord) => {
  const payload = toBytes(record.payloadBase64).length;
  return 2 + (payload < 256 ? 1 : 4) + new TextEncoder().encode(record.type).length + payload;
};

/** 除第一条文本以外的记录占多少字节 */
export const nfcOtherBytes = (records: NfcRecord[]) => {
  const index = records.findIndex(isText);
  return records.reduce((sum, record, i) => (i === index ? sum : sum + recordBytes(record)), 0);
};

/* ---------------- 改内容之前的检查 ---------------- */

export type NfcEditRefusal = "no_tag" | "read_only" | "changed";

/** 标签必须正贴着、能写，而且内容和改之前看到的一样；可以改返回 null */
export const nfcCheckEdit = (
  tag: Pick<NfcTagEvent, "uid" | "writable" | "ndef"> | null,
  uid: string,
  base: string,
): NfcEditRefusal | null => {
  if (tag?.uid !== uid) {
    return "no_tag";
  }
  if (!tag.writable) {
    return "read_only";
  }
  return (tag.ndef.state === "ok" ? (tag.ndef.text ?? "") : "") === base ? null : "changed";
};

/* ---------------- 标签详情 ---------------- */

export const NFC_CONNECTIONS = 10;

/** 这些结果说明已经动过标签但没写完，里面的内容靠不住 */
const BROKEN = ["WRITE_FAILED", "VERIFY_FAILED", "INTERRUPTED"];

export const nfcLeftBroken = (write: { code: string | null; bytesWritten: number }) =>
  write.code !== null &&
  BROKEN.includes(write.code) &&
  // WRITE_FAILED 可能一个字节都没动（请求不合法、还没开始就拿开）
  (write.code !== "WRITE_FAILED" || write.bytesWritten > 0);

/** seq 是到达序号：先后只看它，不看时间，时钟会往回跳 */
export type NfcSeenItem = Pick<
  NfcTagEvent,
  "id" | "tabletId" | "chip" | "capacityBytes" | "writable" | "ndef" | "replayed" | "seenAt"
> & { seq: number };

/** seq 是出结果时最后一次碰标签的到达序号 */
export type NfcWriteItem = {
  seq: number;
  code: string | null;
  bytesWritten: number;
  records: NfcRecord[];
  /** 平板离线软件写的：发生时的那次碰标签可能也是补传来的 */
  local: boolean;
};

const ms = (iso: string) => Date.parse(iso) || 0;

/**
 * 新的在前。当场碰的按到达顺序（时钟会往回跳，不能信）；
 * 补传的到得晚、发生得早，按发生时间插回去。
 */
const inOrder = <T extends NfcSeenItem>(events: T[]): T[] => {
  const list = events.filter((event) => !event.replayed).sort((a, b) => b.seq - a.seq);
  for (const event of events.filter((item) => item.replayed).sort((a, b) => a.seq - b.seq)) {
    const index = list.findIndex((item) => ms(item.seenAt) <= ms(event.seenAt));
    list.splice(index < 0 ? list.length : index, 0, event);
  }
  return list;
};

/** writes 要后出结果的在前。没碰过这张标签返回 null */
export const nfcTagDetail = (
  uid: string,
  seen: NfcSeenItem[],
  writes: NfcWriteItem[],
): NfcTagDetail | null => {
  const events = inOrder(seen);
  const latest = events[0];
  if (!latest) {
    return null;
  }

  // 当前内容 = 最后一次读到的，再叠加之后写过的
  let ndef: Ndef | null = latest.ndef;
  for (const write of writes.filter((item) => item.seq >= latest.seq).reverse()) {
    if (write.code === "OK") {
      ndef = nfcNdefOf(write.records);
    } else if (nfcLeftBroken(write)) {
      ndef = null;
    }
  }

  const last = writes[0];
  const incomplete = ndef === null || ndef.state === "empty" || ndef.state === "corrupt";
  const unfinished = last && nfcLeftBroken(last) && incomplete ? nfcTextOf(last.records) : "";

  // 每次写入归到它发生时的那次连接上
  const arrived = [...seen].sort((a, b) => b.seq - a.seq);
  const actions = new Map<string, NfcConnection["action"]>();
  for (const write of writes) {
    const event = arrived.find((item) => item.seq <= write.seq && (write.local || !item.replayed));
    // writes 是新的在前：同一次连接里写过几回，显示最后一回的结果
    if (!event || actions.has(event.id)) {
      continue;
    }
    if (write.code === "OK") {
      actions.set(event.id, "written");
    } else if (nfcLeftBroken(write)) {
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
    otherBytes: ndef?.state === "ok" ? nfcOtherBytes(ndef.records) : 0,
    unfinished: unfinished === "" ? null : unfinished,
    connections: events.slice(0, NFC_CONNECTIONS).map((event) => ({
      id: event.id,
      tabletId: event.tabletId,
      at: event.seenAt,
      replayed: event.replayed,
      action: actions.get(event.id) ?? "read",
    })),
  };
};
