import type { NfcRecord, NfcTagEvent } from "@shearer/contracts";

type Ndef = NfcTagEvent["ndef"];

const isText = (record: NfcRecord) => record.tnf === 1 && record.type === "T";

/** 一条中文文本记录 */
export const textRecord = (text: string): NfcRecord => ({
  tnf: 1,
  type: "T",
  payloadBase64: Buffer.concat([Buffer.from([2]), Buffer.from(`zh${text}`, "utf8")]).toString("base64"),
});

/** 第一条文本记录的文字；没有就是空串 */
export const textOf = (records: NfcRecord[]): string => {
  const record = records.find(isText);
  if (!record) {
    return "";
  }
  const payload = Buffer.from(record.payloadBase64, "base64");
  const start = 1 + ((payload[0] ?? 0) & 0x3f);
  // 最高位是 1 表示 UTF-16（大端），别的写卡软件可能用
  if (((payload[0] ?? 0) & 0x80) !== 0) {
    return Buffer.from(payload.subarray(start, start + ((payload.length - start) & ~1))).swap16().toString("utf16le");
  }
  return payload.subarray(start).toString("utf8");
};

/** 只换文字，其他记录（网址之类）原样保留；文字为空就去掉那条记录 */
export const replaceText = (ndef: Ndef, text: string): NfcRecord[] => {
  const records = ndef.state === "ok" ? [...ndef.records] : [];
  const index = records.findIndex(isText);
  const added = text === "" ? [] : [textRecord(text)];
  if (index >= 0) {
    records.splice(index, 1, ...added);
  } else {
    records.unshift(...added);
  }
  return records;
};

export const ndefOf = (records: NfcRecord[]): Ndef => ({
  state: records.length > 0 ? "ok" : "empty",
  records,
  text: records.some(isText) ? textOf(records) : null,
});

/** 一条记录在标签上占多少字节 */
export const recordBytes = (record: NfcRecord) => {
  const payload = Buffer.from(record.payloadBase64, "base64").length;
  return 2 + (payload < 256 ? 1 : 4) + Buffer.byteLength(record.type) + payload;
};

export const otherBytes = (records: NfcRecord[]) => {
  const index = records.findIndex(isText);
  return records.reduce((sum, record, i) => (i === index ? sum : sum + recordBytes(record)), 0);
};
