/**
 * 共享内存实时读取（/api/shm/live 的数据源）。
 *
 * - 共享内存：Linux/WSL 下为 /dev/shm/td3sharemem 文件（回放器创建），
 *   每次请求整块读入做快照解析；Windows 部署时需改由采集器侧转发（见 docs）。
 * - 变量定义：读 dataplane 的 shearer.db（collector 启动时灌种子），
 *   只读打开，10s 缓存。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  MachineMotion,
  ShmFault,
  ShmFifo,
  ShmLiveResponse,
  ShmOpsGroup,
  ShmVariable,
} from "@shearer/contracts";

const SHM_NAME = process.env.SHEARER_SHM_NAME ?? "td3sharemem";
const SHM_PATH = `/dev/shm/${SHM_NAME}`;
const SHM_WORDS = 4096;

// 回放器元数据字（与 services/dataplane/internal/shm/shm.go 保持一致）
const META_HEARTBEAT = 4090;
const META_RECORD_LO = 4091;
const META_RECORD_HI = 4092;
const META_FILE_INDEX = 4093;
const META_FILE_TOTAL = 4094;
const META_INTERVAL_MS = 4095;

const FIFO_BASE = 3400;
const FIFO_MODULES = ["BOC", "HPC", "MOC"] as const;

const packageRoot = resolve(__dirname, "..", "..");
const DATAPLANE_DB =
  process.env.SHEARER_DATAPLANE_DB ??
  resolve(packageRoot, "..", "dataplane", "data", "shearer.db");

// 32 位操作码各 bit 的指令名（与 dataplane defs.OpNames 一致）
const OP_NAMES: Record<number, string> = {
  16: "向左", 17: "泵停", 18: "右顺", 19: "左顺",
  20: "顶升", 21: "破升", 22: "右升", 23: "左升",
  24: "减速", 25: "牵停", 26: "运停", 27: "破停",
  28: "右截停", 29: "左截停", 30: "总停", 31: "急停",
  0: "向右", 1: "泵启", 2: "右逆", 3: "左逆",
  4: "顶降", 5: "破降", 6: "右降", 7: "左降",
  8: "加速", 9: "牵启", 10: "显示", 11: "破启",
  12: "右截启", 13: "左截启", 14: "总启", 15: "F2",
};

type SensorDefRow = {
  add: number;
  category: string;
  name: string;
  std_tag: string;
  accuracy: number;
  unit: string;
  org: string;
  signed: number;
  sheet: string;
};
type StatusDefRow = {
  add: number;
  category: string;
  status: string;
  std_tag: string;
  org: string;
  sheet: string;
};
type FaultMapRow = { fault_code: number; org: string; name: string; trigger: string };
type OpsMapRow = {
  group_no: number;
  source_name: string;
  source_type: string;
  addr_hi: number;
  addr_lo: number;
};

type DefiCache = {
  sensors: SensorDefRow[];
  statuses: StatusDefRow[];
  faults: FaultMapRow[];
  ops: OpsMapRow[];
  loadedAt: number;
};

let defiCache: DefiCache | null = null;

const loadDefi = (): DefiCache | null => {
  if (defiCache && Date.now() - defiCache.loadedAt < 10_000) {
    return defiCache;
  }

  if (!existsSync(DATAPLANE_DB)) {
    return null;
  }

  let db: DatabaseSync | null = null;

  try {
    db = new DatabaseSync(DATAPLANE_DB, { readOnly: true });
    defiCache = {
      sensors: db
        .prepare(
          `SELECT "add" AS "add", category, name, std_tag, accuracy, unit, org, signed, sheet
           FROM sensor_data_defi ORDER BY "add"`,
        )
        .all() as SensorDefRow[],
      statuses: db
        .prepare(
          `SELECT "add" AS "add", category, status, std_tag, org, sheet
           FROM status_data_defi ORDER BY "add"`,
        )
        .all() as StatusDefRow[],
      faults: db
        .prepare(
          `SELECT fault_code, org, name, trigger FROM fault_map
           WHERE trigger != 'fifo' ORDER BY fault_code`,
        )
        .all() as FaultMapRow[],
      ops: db
        .prepare(
          `SELECT group_no, source_name, source_type, addr_hi, addr_lo
           FROM ops_map ORDER BY group_no`,
        )
        .all() as OpsMapRow[],
      loadedAt: Date.now(),
    };
    return defiCache;
  } catch {
    return defiCache; // 数据库暂不可读时沿用旧缓存
  } finally {
    db?.close();
  }
};

const toInt16 = (v: number) => (v >= 0x8000 ? v - 0x10000 : v);

const faultActive = (trigger: string, v: number): boolean => {
  if (trigger === "bit") return v === 1;
  if (trigger === "bit_inv") return v === 0;
  if (trigger.startsWith("eq:")) return v === Number(trigger.slice(3));
  if (trigger.startsWith("neq:")) return v !== Number(trigger.slice(4));
  return false;
};

const FRESH_FOR_MS = 3_000;
let lastRecords: number | null = null;
let lastReadAt = -Infinity;
let lastAdvanceAt = -Infinity;

function readSnapshot(): Buffer | null {
  let buf: Buffer | null;
  try {
    buf = readFileSync(SHM_PATH);
    if (buf.length < SHM_WORDS * 2) buf = null;
  } catch {
    buf = null;
  }
  const records = buf?.readUInt32LE(META_RECORD_LO * 2) ?? null;
  const now = performance.now();
  if (!records || lastRecords === null || records < lastRecords || now - lastReadAt >= FRESH_FOR_MS) {
    // A resident segment can outlive its writer. Its first value only establishes a baseline.
    lastAdvanceAt = -Infinity;
  } else if (records > lastRecords) {
    lastAdvanceAt = now;
  }
  lastRecords = records;
  lastReadAt = now;
  return buf;
}

// Sample the 8 KiB segment once per second for all tablets. Only requests decode its variables.
export function watchShmHeartbeat() {
  readSnapshot();
  const timer = setInterval(readSnapshot, 1_000);
  timer.unref();
  return () => clearInterval(timer);
}

export const readShmLive = (tags?: ReadonlySet<string>): ShmLiveResponse => {
  const empty: ShmLiveResponse = {
    available: false,
    shmName: SHM_NAME,
    meta: null,
    variables: [],
    ops: [],
    faults: [],
    fifos: [],
  };

  const buf = readSnapshot();
  if (!buf) return empty;

  const word = (addr: number) => buf.readUInt16LE(addr * 2);

  const meta = {
    heartbeat: word(META_HEARTBEAT),
    records: word(META_RECORD_HI) * 65536 + word(META_RECORD_LO),
    fileIndex: word(META_FILE_INDEX),
    fileTotal: word(META_FILE_TOTAL),
    intervalMs: word(META_INTERVAL_MS),
    replayerAlive: lastReadAt - lastAdvanceAt < FRESH_FOR_MS,
  };

  const defi = loadDefi();

  if (!defi) {
    return { ...empty, available: true, meta };
  }

  const variables: ShmVariable[] = [];

  for (const s of defi.sensors) {
    if (tags && !tags.has(s.std_tag)) continue;
    const raw = word(s.add);
    const base = s.signed ? toInt16(raw) : raw;
    variables.push({
      add: s.add,
      kind: "sensor",
      category: s.category,
      name: s.name,
      stdTag: s.std_tag,
      org: s.org,
      raw,
      value: Number((base * s.accuracy).toFixed(4)),
      unit: s.unit,
      sheet: s.sheet,
    });
  }

  for (const s of defi.statuses) {
    if (tags && !tags.has(s.std_tag)) continue;
    const raw = word(s.add);
    variables.push({
      add: s.add,
      kind: "status",
      category: s.category,
      name: s.status,
      stdTag: s.std_tag,
      org: s.org,
      raw,
      value: raw === 0 ? 0 : 1,
      unit: "",
      sheet: s.sheet,
    });
  }

  if (tags) return { ...empty, available: true, meta, variables };

  const ops: ShmOpsGroup[] = defi.ops.map((g) => {
    const code = word(g.addr_hi) * 65536 + word(g.addr_lo);
    const activeOps: string[] = [];

    for (let bit = 0; bit < 32; bit += 1) {
      if ((code & (2 ** bit)) !== 0 && OP_NAMES[bit]) {
        activeOps.push(OP_NAMES[bit]);
      }
    }

    return {
      groupNo: g.group_no,
      sourceName: g.source_name,
      sourceType: g.source_type,
      hex: `0x${code.toString(16).toUpperCase().padStart(8, "0")}`,
      activeOps,
    };
  });

  const faults: ShmFault[] = defi.faults.map((f) => {
    const raw = word(f.fault_code);

    return {
      code: f.fault_code,
      name: f.name,
      trigger: f.trigger,
      raw,
      active: faultActive(f.trigger, raw),
    };
  });

  const fifos: ShmFifo[] = FIFO_MODULES.map((module, gi) => ({
    module,
    words: [0, 1, 2, 3].map((i) => word(FIFO_BASE + gi * 4 + i)),
  }));

  return {
    available: true,
    shmName: SHM_NAME,
    meta,
    variables,
    ops,
    faults,
    fifos,
  };
};

const motionTags = new Set([
  "moving_left", "moving_right", "moc_comm_ok",
  ...["left", "right"].flatMap((side) =>
    ["swing_sensor_ok", "arm_swing_angle", "arm_height", "cutter_running",
      "pos_encoder_ok", "speed_measured", "position"].map((tag) => `${side}_${tag}`)),
]);

/** 同一帧采集左右两侧，只向平板传送动画所需的反馈。 */
export function readMachineMotion(): MachineMotion | null {
  const { meta, variables } = readShmLive(motionTags);
  if (!meta?.replayerAlive || !meta.records || !variables.length) return null;
  const values = new Map(variables.filter((v) => v.org).map((v) => [v.stdTag, v.value]));
  const arm = (side: "left" | "right") => {
    const valid = values.get(`${side}_swing_sensor_ok`) === 1;
    const angle = values.get(`${side}_arm_swing_angle`);
    const running = values.get("moc_comm_ok") === 1 ? values.get(`${side}_cutter_running`) : undefined;
    return {
      angleDeg: valid && angle !== undefined && Math.abs(angle) <= 90 ? angle : null,
      heightM: valid ? values.get(`${side}_arm_height`) ?? null : null,
      cutterRunning: running === undefined ? null : running === 1,
    };
  };

  // 有符号速度在换向时会变负。绝对值给速度表，方向用主控的独立反馈位。
  let speedMmin: number | null = null;
  let positionM: number | null = null;
  for (const side of ["left", "right"]) {
    if (values.get(`${side}_pos_encoder_ok`) !== 1) continue;
    const speed = values.get(`${side}_speed_measured`);
    if (speedMmin === null && speed !== undefined && Math.abs(speed) < 600) speedMmin = Math.abs(speed);
    positionM ??= values.get(`${side}_position`) ?? null;
  }
  const left = values.get("moving_left");
  const right = values.get("moving_right");
  let direction: MachineMotion["direction"] = null;
  if (speedMmin === 0) direction = "stopped";
  else if (speedMmin !== null && left === 1 && right === 0) direction = "left";
  else if (speedMmin !== null && left === 0 && right === 1) direction = "right";

  return { sequence: meta.records, direction, speedMmin, positionM, left: arm("left"), right: arm("right") };
}
