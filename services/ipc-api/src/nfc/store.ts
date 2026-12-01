import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  NfcRecordSchema,
  NfcTabletIdSchema,
  NfcTagEventSchema,
  NfcWriteSchema,
  type NfcAgentMessage,
  type NfcRecord,
  type NfcTagEvent,
  type NfcWrite,
} from "@shearer/contracts";

type WriteResult = Extract<NfcAgentMessage, { type: "write.result" }>;

type LocalWrite = Extract<NfcAgentMessage, { type: "write.local" }>;

type WriteRow = {
  command_id: string;
  tablet_id: string;
  uid: string;
  timeout_ms: number;
  requested_at: string;
  stage: string | null;
  code: string | null;
  message: string;
  bytes_written: number;
  write_ms: number;
  finished_at: string | null;
};

const MAX_EVENTS = 20000;
/** requested_by 为它 = 平板离线软件写的 */
const LOCAL = "@tablet";

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

const toWrite = (row: WriteRow): NfcWrite =>
  NfcWriteSchema.parse({
    commandId: row.command_id,
    tabletId: row.tablet_id,
    uid: row.uid,
    stage: row.stage,
    code: row.code,
    message: row.message,
    requestedAt: row.requested_at,
    finishedAt: row.finished_at,
    bytesWritten: row.bytes_written,
    writeMs: row.write_ms,
  });

export class NfcStore {
  private inserts = 0;

  constructor(private readonly db: DatabaseSync) {}

  registerTablet(tabletId: string, key: string) {
    this.db
      .prepare(
        `INSERT INTO nfc_tablets (tablet_id, key_sha256) VALUES (?, ?)
         ON CONFLICT(tablet_id) DO UPDATE SET key_sha256 = excluded.key_sha256`,
      )
      .run(NfcTabletIdSchema.parse(tabletId), hashKey(key));
  }

  tabletByKey(key: string): string | null {
    const row = this.db
      .prepare("SELECT tablet_id FROM nfc_tablets WHERE key_sha256 = ?")
      .get(hashKey(key)) as { tablet_id: string } | undefined;
    return row?.tablet_id ?? null;
  }

  tabletIds(): string[] {
    const rows = this.db.prepare("SELECT tablet_id FROM nfc_tablets ORDER BY tablet_id").all();
    return (rows as Array<{ tablet_id: string }>).map((row) => row.tablet_id);
  }

  /** 返回 false = 这条消息以前收过（小助手没等到 ack 重发的） */
  addTagEvent(event: NfcTagEvent): boolean {
    const added = this.db
      .prepare(
        `INSERT OR IGNORE INTO nfc_tag_events (id, tablet_id, uid, event_json, received_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(event.id, event.tabletId, event.uid, JSON.stringify(event), event.receivedAt);
    if (++this.inserts % 500 === 0) {
      this.db
        .prepare(
          `DELETE FROM nfc_tag_events WHERE rowid <=
             (SELECT MAX(rowid) FROM nfc_tag_events) - ${MAX_EVENTS}`,
        )
        .run();
    }
    return added.changes > 0;
  }

  recentTagEvents(tabletId: string, limit: number): NfcTagEvent[] {
    const rows = this.db
      .prepare("SELECT event_json FROM nfc_tag_events WHERE tablet_id = ? ORDER BY rowid DESC LIMIT ?")
      .all(tabletId, limit) as Array<{ event_json: string }>;
    return rows.map((row) => NfcTagEventSchema.parse(JSON.parse(row.event_json)));
  }

  addWrite(write: {
    commandId: string;
    tabletId: string;
    uid: string;
    records: NfcRecord[];
    requestedBy: string | null;
    timeoutMs: number;
  }) {
    this.db
      .prepare(
        `INSERT INTO nfc_writes (command_id, tablet_id, uid, records_json, requested_by, requested_at, timeout_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        write.commandId,
        write.tabletId,
        write.uid,
        JSON.stringify(write.records),
        write.requestedBy,
        new Date().toISOString(),
        write.timeoutMs,
      );
  }

  getWrite(commandId: string): NfcWrite | null {
    const row = this.db
      .prepare("SELECT * FROM nfc_writes WHERE command_id = ?")
      .get(commandId) as WriteRow | undefined;
    return row ? toWrite(row) : null;
  }

  pendingWrites(): Array<{ commandId: string; timeoutMs: number }> {
    const rows = this.db
      .prepare("SELECT command_id, timeout_ms FROM nfc_writes WHERE code IS NULL")
      .all() as Array<{ command_id: string; timeout_ms: number }>;
    return rows.map((row) => ({ commandId: row.command_id, timeoutMs: row.timeout_ms }));
  }

  /** 按到达顺序，新的在前。seq 是到达序号 */
  tagEventsOf(uid: string, limit: number): Array<NfcTagEvent & { seq: number }> {
    const rows = this.db
      .prepare("SELECT rowid AS seq, event_json FROM nfc_tag_events WHERE uid = ? ORDER BY rowid DESC LIMIT ?")
      .all(uid, limit) as Array<{ seq: number; event_json: string }>;
    return rows.map((row) => ({ seq: row.seq, ...NfcTagEventSchema.parse(JSON.parse(row.event_json)) }));
  }

  /** 已有结果的写入，后出结果的在前。seq 是出结果时最后一次碰标签的到达序号 */
  finishedWritesOf(
    uid: string,
    limit: number,
  ): Array<NfcWrite & { records: NfcRecord[]; seq: number; local: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM nfc_writes WHERE uid = ? AND finished_at IS NOT NULL
         ORDER BY after_event DESC, finish_seq DESC LIMIT ?`,
      )
      .all(uid, limit) as Array<WriteRow & { records_json: string; requested_by: string | null; after_event: number | null }>;
    return rows.map((row) => ({
      ...toWrite(row),
      records: NfcRecordSchema.array().parse(JSON.parse(row.records_json)),
      seq: row.after_event ?? 0,
      local: row.requested_by === LOCAL,
    }));
  }

  recordsOf(commandId: string): NfcRecord[] {
    const row = this.db
      .prepare("SELECT records_json FROM nfc_writes WHERE command_id = ?")
      .get(commandId) as { records_json: string } | undefined;
    return row ? NfcRecordSchema.array().parse(JSON.parse(row.records_json)) : [];
  }

  /** 平板离线软件写的。返回 false = 以前收过 */
  addLocalWrite(tabletId: string, message: LocalWrite): boolean {
    const now = new Date().toISOString();
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO nfc_writes
             (command_id, tablet_id, uid, records_json, requested_by, requested_at, timeout_ms,
              code, message, bytes_written, write_ms, finished_at, after_event, finish_seq)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?,
             (SELECT COALESCE(MAX(rowid), 0) FROM nfc_tag_events),
             (SELECT COALESCE(MAX(finish_seq), 0) + 1 FROM nfc_writes))`,
        )
        .run(
          message.commandId,
          tabletId,
          message.uid,
          JSON.stringify(message.records),
          LOCAL,
          now,
          message.code,
          message.message,
          message.bytesWritten,
          message.writeMs,
          now,
        ).changes > 0
    );
  }

  /** 已经有结果的命令不再退回到进行中 */
  setStage(commandId: string, tabletId: string, stage: string): boolean {
    return (
      this.db
        .prepare("UPDATE nfc_writes SET stage = ? WHERE command_id = ? AND tablet_id = ? AND code IS NULL")
        .run(stage, commandId, tabletId).changes > 0
    );
  }

  /** 记结果，只认第一次；NO_RESPONSE 是工控机自己猜的，真结果来了可以覆盖它 */
  finishWrite(commandId: string, tabletId: string, result: Pick<WriteResult, "message" | "bytesWritten" | "writeMs"> & { code: string }): boolean {
    return (
      this.db
        .prepare(
          `UPDATE nfc_writes SET code = ?, message = ?, bytes_written = ?, write_ms = ?, finished_at = ?,
             after_event = (SELECT COALESCE(MAX(rowid), 0) FROM nfc_tag_events),
             finish_seq = (SELECT COALESCE(MAX(finish_seq), 0) + 1 FROM nfc_writes)
           WHERE command_id = ? AND tablet_id = ? AND (code IS NULL OR (code = 'NO_RESPONSE' AND ? <> 'NO_RESPONSE'))`,
        )
        .run(
          result.code,
          result.message,
          result.bytesWritten,
          result.writeMs,
          new Date().toISOString(),
          commandId,
          tabletId,
          result.code,
        ).changes > 0
    );
  }
}
