/** 标签里的信息：一行一条 */
export const toEntries = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");

export type NfcEdit =
  | { kind: "add"; text: string }
  | { kind: "change"; index: number; text: string }
  | { kind: "remove"; index: number };

/** 输入框里粘进来的换行当空格，保证一条还是一条 */
export const cleanEntry = (text: string) => text.replace(/\s+/g, " ").trim();

export const applyEdit = (entries: string[], edit: NfcEdit): string => {
  const next = [...entries];
  if (edit.kind === "add") {
    next.push(cleanEntry(edit.text));
  } else if (edit.kind === "change") {
    next[edit.index] = cleanEntry(edit.text);
  } else {
    next.splice(edit.index, 1);
  }
  return next.join("\n");
};

/** NTAG 出厂自带的锁控制块，占用户区开头 5 字节 */
const LOCK_TLV_BYTES = 5;

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/** 写完这些文字还剩几个字节；负数 = 写不下。最终以小助手核对为准 */
export const bytesLeft = (capacityBytes: number, text: string, otherBytes: number) => {
  const payload = 3 + utf8Bytes(text);
  const record = text === "" ? 0 : (payload < 256 ? 4 : 7) + payload;
  const message = record + otherBytes;
  return capacityBytes - LOCK_TLV_BYTES - (message < 255 ? 2 : 4) - message;
};

/** 04007384 → 04 00 73 84，方便人核对 */
export const formatUid = (uid: string) => uid.replace(/(..)(?=.)/g, "$1 ");
