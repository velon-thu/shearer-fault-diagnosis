import { z } from "zod";

/* ---------------- 平板小助手（nfc-agent）协议 v1 ---------------- */

/** 标签 UID：4 / 7 / 10 字节，大写十六进制、无空格 */
export const NfcUidSchema = z.string().regex(/^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/);

export const NfcTabletIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

export const NfcRecordSchema = z.object({
  tnf: z.number().int().min(0).max(7),
  type: z.string().max(255),
  payloadBase64: z.string(),
});

export const NfcNdefSchema = z.object({
  state: z.enum(["ok", "empty", "unformatted", "corrupt"]),
  records: z.array(NfcRecordSchema),
  text: z.string().nullable(),
});

export const NfcReaderStateSchema = z.enum(["ready", "missing", "error"]);

export const NfcWriteStageSchema = z.enum(["waiting_tag", "wrong_tag", "writing", "verifying"]);

/** 小助手回报的结果码 */
export const NfcAgentWriteCodeSchema = z.enum([
  "OK",
  "NO_TAG_TIMEOUT",
  "UID_MISMATCH",
  "CAPACITY_EXCEEDED",
  "TAG_READONLY",
  "UNSUPPORTED_TAG",
  "WRITE_FAILED",
  "VERIFY_FAILED",
  "READER_UNAVAILABLE",
  "CANCELLED",
  "BUSY",
  "INTERRUPTED",
]);

const agentBase = { v: z.literal(1), id: z.string().min(1).max(64), ts: z.string().min(1).max(64) };

export const NfcAgentMessageSchema = z.discriminatedUnion("type", [
  z.object({
    ...agentBase,
    type: z.literal("hello"),
    tabletId: NfcTabletIdSchema,
    agentVersion: z.string(),
    hostname: z.string(),
    reader: z.object({
      state: NfcReaderStateSchema,
      firmware: z.string(),
      serial: z.string(),
    }),
  }),
  z.object({
    ...agentBase,
    type: z.literal("reader.state"),
    state: NfcReaderStateSchema,
    detail: z.string(),
  }),
  z.object({
    ...agentBase,
    type: z.literal("tag.seen"),
    uid: NfcUidSchema,
    chip: z.string(),
    capacityBytes: z.number().int(),
    writable: z.boolean(),
    ndef: NfcNdefSchema,
    readMs: z.number(),
    replayed: z.boolean(),
  }),
  z.object({ ...agentBase, type: z.literal("tag.removed"), uid: NfcUidSchema }),
  z.object({
    ...agentBase,
    type: z.literal("write.progress"),
    commandId: z.string(),
    stage: NfcWriteStageSchema,
    uid: z.string().nullable(),
  }),
  z.object({
    ...agentBase,
    type: z.literal("write.result"),
    commandId: z.string(),
    ok: z.boolean(),
    code: NfcAgentWriteCodeSchema,
    message: z.string(),
    uid: z.string().nullable(),
    verified: z.boolean(),
    bytesWritten: z.number().int(),
    writeMs: z.number(),
    replayed: z.boolean(),
  }),
  // 平板离线软件写的，告诉工控机一声（v1 之后加的，需要 ack）
  z.object({
    ...agentBase,
    type: z.literal("write.local"),
    commandId: z.string(),
    code: NfcAgentWriteCodeSchema,
    message: z.string(),
    uid: NfcUidSchema,
    records: z.array(NfcRecordSchema),
    bytesWritten: z.number().int(),
    writeMs: z.number(),
    replayed: z.boolean(),
  }),
]);

/* ---------------- 工控机 ⇄ 网页 ---------------- */

export const NfcTagEventSchema = z.object({
  id: z.string(),
  tabletId: NfcTabletIdSchema,
  uid: NfcUidSchema,
  chip: z.string(),
  capacityBytes: z.number().int(),
  writable: z.boolean(),
  ndef: NfcNdefSchema,
  /** true = 断网期间碰的，恢复后补传：只进记录，不当成刚刚碰了一下 */
  replayed: z.boolean(),
  /** 平板上的时间 */
  seenAt: z.string(),
  /** 工控机收到的时间 */
  receivedAt: z.string(),
});

export const NfcTabletSchema = z.object({
  tabletId: NfcTabletIdSchema,
  online: z.boolean(),
  reader: NfcReaderStateSchema.nullable(),
  /** 正放在读卡器上的标签 */
  tag: NfcTagEventSchema.nullable(),
});

/** NO_RESPONSE：平板一直没回音，不知道写没写成 */
export const NfcWriteCodeSchema = z.enum([...NfcAgentWriteCodeSchema.options, "NO_RESPONSE"]);

export const NfcWriteSchema = z.object({
  commandId: z.string(),
  tabletId: NfcTabletIdSchema,
  uid: NfcUidSchema,
  stage: NfcWriteStageSchema.nullable(),
  /** 空 = 还没有结果 */
  code: NfcWriteCodeSchema.nullable(),
  message: z.string(),
  requestedAt: z.string(),
  finishedAt: z.string().nullable(),
  bytesWritten: z.number().int(),
  writeMs: z.number(),
});

export const NfcWriteRequestSchema = z
  .object({
    uid: NfcUidSchema,
    text: z.string().max(800).optional(),
    records: z.array(NfcRecordSchema).max(16).optional(),
    timeoutMs: z.number().int().min(1000).max(300000).default(30000),
  })
  .refine((value) => (value.text === undefined) !== (value.records === undefined), {
    message: "text 和 records 必须且只能给一个",
  });

/** 标签的一次连接 */
export const NfcConnectionSchema = z.object({
  id: z.string(),
  tabletId: NfcTabletIdSchema,
  /** 平板上的时间 */
  at: z.string(),
  replayed: z.boolean(),
  action: z.enum(["read", "written", "write_failed"]),
});

export const NfcTagDetailSchema = z.object({
  uid: NfcUidSchema,
  chip: z.string(),
  capacityBytes: z.number().int(),
  writable: z.boolean(),
  /** unknown = 上次没写完，要重新贴一下才知道里面是什么 */
  state: z.enum([...NfcNdefSchema.shape.state.options, "unknown"]),
  text: z.string(),
  /** 除文字以外的其他记录占多少字节，改文字时原样保留 */
  otherBytes: z.number().int(),
  /** 上次没写完的内容，可以重新写 */
  unfinished: z.string().nullable(),
  connections: z.array(NfcConnectionSchema),
});

export const NfcTextEditRequestSchema = z.object({
  /** 修改前看到的内容；和标签里现在的不一样就不写，免得盖掉别人改的 */
  base: z.string(),
  text: z.string().max(800),
});

export const NfcTabletsResponseSchema = z.object({ tablets: z.array(NfcTabletSchema) });
export const NfcTagEventsResponseSchema = z.object({ events: z.array(NfcTagEventSchema) });

/** 网页 → 工控机：连上后的第一条 */
export const NfcSubscribeSchema = z.object({
  type: z.literal("subscribe"),
  tabletId: NfcTabletIdSchema,
  token: z.string().min(1),
});

/** 工控机 → 网页 */
export const NfcPushMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tablet"), data: NfcTabletSchema }),
  z.object({ type: z.literal("tag"), data: NfcTagEventSchema }),
  z.object({ type: z.literal("write"), data: NfcWriteSchema }),
]);

export type NfcRecord = z.infer<typeof NfcRecordSchema>;
export type NfcReaderState = z.infer<typeof NfcReaderStateSchema>;
export type NfcAgentMessage = z.infer<typeof NfcAgentMessageSchema>;
export type NfcTagEvent = z.infer<typeof NfcTagEventSchema>;
export type NfcTablet = z.infer<typeof NfcTabletSchema>;
export type NfcWrite = z.infer<typeof NfcWriteSchema>;
export type NfcWriteRequest = z.infer<typeof NfcWriteRequestSchema>;
export type NfcConnection = z.infer<typeof NfcConnectionSchema>;
export type NfcTagDetail = z.infer<typeof NfcTagDetailSchema>;
export type NfcPushMessage = z.infer<typeof NfcPushMessageSchema>;
