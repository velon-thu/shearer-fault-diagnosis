import type { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import {
  ApiErrorResponseSchema,
  ArmEvidenceQuerySchema,
  ArmEvidenceSchema,
  DataWindowSchema,
  DiagnosisTreesResponseSchema,
  DowntimeQuerySchema,
  DowntimeResponseSchema,
  FaultRulesResponseSchema,
  InternalFaultRulesSchema,
  LiveFaultsResponseSchema,
  MachineStatusSchema,
  MachineMotionSchema,
  FreezeFrameSchema,
  HealthReportSchema,
  TimelineQuerySchema,
  TimelineResponseSchema,
  AuthLoginRequestSchema,
  AuthLoginResponseSchema,
  AuthLogoutResponseSchema,
  AuthMeResponseSchema,
  BootstrapResponseSchema,
  CheckinsQuerySchema,
  CheckinsResponseSchema,
  CheckinsSubmitRequestSchema,
  CuttingAnalysisQuerySchema,
  CuttingAnalysisResponseSchema,
  FaultCodeResultSchema,
  FaultCodeSearchQuerySchema,
  HealthResponseSchema,
  HomeSummarySchema,
  KnowledgeAssetsResponseSchema,
  LiveMessageSchema,
  MotorEvidenceSchema,
  PumpAnalysisQuerySchema,
  PumpAnalysisResponseSchema,
  RankingsQuerySchema,
  RankingsResponseSchema,
  RunCycleResponseSchema,
  SensorDetailSchema,
  SensorIdParamsSchema,
  SensorSummarySchema,
  SensorTrendPointSchema,
  SensorTrendQuerySchema,
  SettingsSnapshotSchema,
  ShmLiveResponseSchema,
  TractionAnalysisQuerySchema,
  TractionAnalysisResponseSchema,
  TractionEvidenceSchema,
  WeeklyEventSchema,
  createApiSuccessResponseSchema,
} from "@shearer/contracts";
import {
  getMockAuthSession,
  loginWithMockAuth,
  logoutMockAuth,
} from "./mock";
import { initializeSqlite } from "./db/sqlite";
import { readDiagnosisTrees } from "./diagnosis/trees";
import { readMachineMotion, readShmLive, watchShmHeartbeat } from "./shm/live";
import { nfcRoutes } from "./nfc/routes";
import {
  DataplaneDataSourceAdapter,
  type DataSourceAdapter,
} from "./ingest";

const AuthLoginApiResponseSchema = createApiSuccessResponseSchema(AuthLoginResponseSchema);
const AuthMeApiResponseSchema = createApiSuccessResponseSchema(AuthMeResponseSchema);
const AuthLogoutApiResponseSchema = createApiSuccessResponseSchema(AuthLogoutResponseSchema);
const BootstrapApiResponseSchema = createApiSuccessResponseSchema(BootstrapResponseSchema);
const HomeSummaryApiResponseSchema = createApiSuccessResponseSchema(HomeSummarySchema);
const WeeklyEventsApiResponseSchema = createApiSuccessResponseSchema(WeeklyEventSchema.array());
const SensorSummariesApiResponseSchema = createApiSuccessResponseSchema(SensorSummarySchema.array());
const SensorDetailApiResponseSchema = createApiSuccessResponseSchema(SensorDetailSchema);
const SensorTrendApiResponseSchema = createApiSuccessResponseSchema(SensorTrendPointSchema.array());
const FaultCodeResultApiResponseSchema = createApiSuccessResponseSchema(FaultCodeResultSchema);
const RankingsApiResponseSchema = createApiSuccessResponseSchema(RankingsResponseSchema);
const DataWindowApiResponseSchema = createApiSuccessResponseSchema(DataWindowSchema);
const FaultRulesApiResponseSchema = createApiSuccessResponseSchema(FaultRulesResponseSchema);
const InternalFaultRulesApiResponseSchema = createApiSuccessResponseSchema(InternalFaultRulesSchema);
const LiveFaultsApiResponseSchema = createApiSuccessResponseSchema(LiveFaultsResponseSchema);
const DowntimeApiResponseSchema = createApiSuccessResponseSchema(DowntimeResponseSchema);
const MachineStatusApiResponseSchema = createApiSuccessResponseSchema(MachineStatusSchema);
const MachineMotionApiResponseSchema = createApiSuccessResponseSchema(MachineMotionSchema.nullable());
const FreezeFrameApiResponseSchema = createApiSuccessResponseSchema(FreezeFrameSchema);
const HealthReportApiResponseSchema = createApiSuccessResponseSchema(HealthReportSchema);
const TimelineApiResponseSchema = createApiSuccessResponseSchema(TimelineResponseSchema);
const CheckinsApiResponseSchema = createApiSuccessResponseSchema(CheckinsResponseSchema);
const KnowledgeAssetsApiResponseSchema = createApiSuccessResponseSchema(KnowledgeAssetsResponseSchema);
const RunCycleApiResponseSchema = createApiSuccessResponseSchema(RunCycleResponseSchema);
const CuttingAnalysisApiResponseSchema = createApiSuccessResponseSchema(CuttingAnalysisResponseSchema);
const PumpAnalysisApiResponseSchema = createApiSuccessResponseSchema(PumpAnalysisResponseSchema);
const SettingsSnapshotApiResponseSchema = createApiSuccessResponseSchema(SettingsSnapshotSchema);
const TractionAnalysisApiResponseSchema = createApiSuccessResponseSchema(TractionAnalysisResponseSchema);
const HealthApiResponseSchema = createApiSuccessResponseSchema(HealthResponseSchema);
const DiagnosisTreesApiResponseSchema = createApiSuccessResponseSchema(DiagnosisTreesResponseSchema);
const ArmEvidenceApiResponseSchema = createApiSuccessResponseSchema(ArmEvidenceSchema);
const TractionEvidenceApiResponseSchema = createApiSuccessResponseSchema(TractionEvidenceSchema);
const MotorEvidenceApiResponseSchema = createApiSuccessResponseSchema(MotorEvidenceSchema);

// 证据窗口缺省 2 小时：短了没样本，长了会把上个班的操作混进来
const EVIDENCE_DEFAULT_WINDOW_MS = 2 * 60 * 60 * 1000;
const ShmLiveApiResponseSchema = createApiSuccessResponseSchema(ShmLiveResponseSchema);

const getBearerToken = (authorizationHeader?: string) => {
  if (!authorizationHeader) {
    return null;
  }

  const [scheme, token] = authorizationHeader.split(" ");

  if (scheme !== "Bearer" || !token) {
    return null;
  }

  return token;
};

const RANGE_MS: Record<string, number> = {
  "10m": 10 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
};

const getRangeWindow = (range: string) => {
  const to = new Date();

  if (range === "all") {
    // from=0 表示"数据库里该测点的全部数据"，由适配器按实际最早数据收窄
    return { from: new Date(0), to };
  }

  const spanMs = RANGE_MS[range] ?? RANGE_MS["24h"];
  return { from: new Date(to.getTime() - spanMs), to };
};

export const buildApp = ({
  adapter = new DataplaneDataSourceAdapter(),
  db = initializeSqlite(),
}: {
  adapter?: DataSourceAdapter;
  db?: DatabaseSync;
} = {}) => {

  const app = Fastify({
    logger: true,
  });

  app.register(cors, {
    origin: true,
  });

  app.register(websocket);
  app.register(nfcRoutes, {
    db,
    authenticate: (token) => getMockAuthSession(token)?.user.employeeNo ?? null,
  });

  let stopHeartbeat: (() => void) | undefined;
  app.addHook("onReady", async () => {
    stopHeartbeat = watchShmHeartbeat();
  });
  app.addHook("onClose", async () => stopHeartbeat?.());

  app.get("/api/health", async () =>
    HealthApiResponseSchema.parse({
      success: true,
      data: {
        status: "ok",
        timestamp: new Date().toISOString(),
      },
    }),
  );

  app.get("/api/shm/live", async () =>
    ShmLiveApiResponseSchema.parse({
      success: true,
      data: readShmLive(),
    }),
  );

  app.get("/api/bootstrap", async () =>
    BootstrapApiResponseSchema.parse({
      success: true,
      data: (await adapter.getLatestSnapshot()).bootstrap,
    }),
  );

  app.post("/api/auth/login", async (request, reply) => {
    const payload = AuthLoginRequestSchema.parse(request.body);
    const session = loginWithMockAuth(payload);

    if (!session) {
      return reply.code(401).send(
        ApiErrorResponseSchema.parse({
          success: false,
          error: {
            code: "AUTH_INVALID_CREDENTIALS",
            message: "工号或密码错误。",
          },
        }),
      );
    }

    return AuthLoginApiResponseSchema.parse({
      success: true,
      data: session,
    });
  });

  app.get("/api/auth/me", async (request, reply) => {
    const token = getBearerToken(request.headers.authorization);
    const session = token ? getMockAuthSession(token) : null;

    if (!session) {
      return reply.code(401).send(
        ApiErrorResponseSchema.parse({
          success: false,
          error: {
            code: "AUTH_UNAUTHORIZED",
            message: "当前登录状态无效，请重新登录。",
          },
        }),
      );
    }

    return AuthMeApiResponseSchema.parse({
      success: true,
      data: session,
    });
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const token = getBearerToken(request.headers.authorization);
    const session = token ? getMockAuthSession(token) : null;

    if (!session || !token) {
      return reply.code(401).send(
        ApiErrorResponseSchema.parse({
          success: false,
          error: {
            code: "AUTH_UNAUTHORIZED",
            message: "当前登录状态无效，请重新登录。",
          },
        }),
      );
    }

    return AuthLogoutApiResponseSchema.parse({
      success: true,
      data: logoutMockAuth(token),
    });
  });

  app.get("/api/home/summary", async () =>
    HomeSummaryApiResponseSchema.parse({
      success: true,
      data: (await adapter.getLatestSnapshot()).homeSummary,
    }),
  );

  app.get("/api/events/weekly", async () =>
    WeeklyEventsApiResponseSchema.parse({
      success: true,
      data: (await adapter.getLatestSnapshot()).weeklyEvents,
    }),
  );

  app.get("/api/sensors", async () =>
    SensorSummariesApiResponseSchema.parse({
      success: true,
      data: await adapter.getSensorSummaries(),
    }),
  );

  app.get("/api/sensors/:id", async (request, reply) => {
    const { id } = SensorIdParamsSchema.parse(request.params);
    const sensor = await adapter.getSensorDetail(id);

    if (!sensor) {
      return reply.code(404).send(
        ApiErrorResponseSchema.parse({
          success: false,
          error: {
            code: "SENSOR_NOT_FOUND",
            message: `未找到传感器 ${id}`,
          },
        }),
      );
    }

    return SensorDetailApiResponseSchema.parse({
      success: true,
      data: sensor,
    });
  });

  app.get("/api/sensors/:id/trend", async (request, reply) => {
    const { id } = SensorIdParamsSchema.parse(request.params);
    const { range, from: fromMs, to: toMs } = SensorTrendQuerySchema.parse(request.query);
    const sensor = await adapter.getSensorDetail(id);

    if (!sensor) {
      return reply.code(404).send(
        ApiErrorResponseSchema.parse({
          success: false,
          error: {
            code: "SENSOR_NOT_FOUND",
            message: `未找到传感器 ${id}`,
          },
        }),
      );
    }

    // 显式 from/to（图表缩放细化）优先于 range 预设
    const { from, to } =
      fromMs !== undefined && toMs !== undefined && toMs > fromMs
        ? { from: new Date(fromMs), to: new Date(toMs) }
        : getRangeWindow(range);

    return SensorTrendApiResponseSchema.parse({
      success: true,
      data: await adapter.getSensorTrend(id, from, to),
    });
  });

  app.get("/api/fault-codes/search", async (request) => {
    const { category, code } = FaultCodeSearchQuerySchema.parse(request.query);

    return FaultCodeResultApiResponseSchema.parse({
      success: true,
      data: await adapter.getFaultCodeResult(category, code),
    });
  });

  app.get("/api/rankings", async (request) => {
    const { start, end, system, from, to } = RankingsQuerySchema.parse(request.query);

    return RankingsApiResponseSchema.parse({
      success: true,
      data: await adapter.getRankings({ start, end, system, fromMs: from, toMs: to }),
    });
  });

  app.get("/api/data-window", async () =>
    DataWindowApiResponseSchema.parse({
      success: true,
      data: await adapter.getDataWindow(),
    }),
  );

  app.get("/api/fault-rules", async () =>
    FaultRulesApiResponseSchema.parse({
      success: true,
      data: await adapter.getFaultRules(),
    }),
  );

  app.get("/api/freeze-frame", async (request) => {
    const query = request.query as Record<string, string>;
    const ts = Number(query.ts);
    // 同一秒常常并发好几条故障，点的是哪条只有前端知道，别让后端靠时间猜
    const name = typeof query.name === "string" && query.name.length > 0 ? query.name : undefined;

    return FreezeFrameApiResponseSchema.parse({
      success: true,
      data: await adapter.getFreezeFrame(Number.isFinite(ts) ? ts : Date.now(), name),
    });
  });

  app.get("/api/health-check", async () =>
    HealthReportApiResponseSchema.parse({
      success: true,
      data: await adapter.getHealthReport(),
    }),
  );

  // 引导性诊断树：原样下发 docs 里那几棵树，前端只做渲染与导航
  app.get("/api/diagnosis-trees", async () =>
    DiagnosisTreesApiResponseSchema.parse({
      success: true,
      data: readDiagnosisTrees(),
    }),
  );

  // 调高证据：诊断树节点旁边挂的数据旁证（三段定位 / 来源分布 / 效率基线 / 机型收敛）
  app.get("/api/diagnosis/arm-evidence", async (request) => {
    const { window } = ArmEvidenceQuerySchema.parse(request.query);

    return ArmEvidenceApiResponseSchema.parse({
      success: true,
      data: await adapter.getArmEvidence(window ?? EVIDENCE_DEFAULT_WINDOW_MS),
    });
  });

  // 牵引证据：系统状态板 / 三段链 / 指令来源 / 变频器 / 松闸链
  app.get("/api/diagnosis/traction-evidence", async (request) => {
    const { window } = ArmEvidenceQuerySchema.parse(request.query);

    return TractionEvidenceApiResponseSchema.parse({
      success: true,
      data: await adapter.getTractionEvidence(window ?? EVIDENCE_DEFAULT_WINDOW_MS),
    });
  });

  // 电机启停证据：四台电机的启动链五位 / 停启指令来源 / 相关激活故障
  app.get("/api/diagnosis/motor-evidence", async (request) => {
    const { window } = ArmEvidenceQuerySchema.parse(request.query);

    return MotorEvidenceApiResponseSchema.parse({
      success: true,
      data: await adapter.getMotorEvidence(window ?? EVIDENCE_DEFAULT_WINDOW_MS),
    });
  });

  app.get("/api/event-timeline", async (request) => {
    const { from, to } = TimelineQuerySchema.parse(request.query);

    return TimelineApiResponseSchema.parse({
      success: true,
      data: await adapter.getEventTimeline(from, to),
    });
  });

  app.get("/api/machine-status", async () =>
    MachineStatusApiResponseSchema.parse({
      success: true,
      data: await adapter.getMachineStatus(),
    }),
  );

  app.get("/api/machine-motion", async () =>
    MachineMotionApiResponseSchema.parse({ success: true, data: readMachineMotion() }),
  );

  app.get("/api/downtime", async (request) => {
    const { from, to } = DowntimeQuerySchema.parse(request.query);

    return DowntimeApiResponseSchema.parse({
      success: true,
      data: await adapter.getDowntime(from, to),
    });
  });

  app.get("/api/live-faults", async () =>
    LiveFaultsApiResponseSchema.parse({
      success: true,
      data: await adapter.getLiveFaults(),
    }),
  );

  app.get("/api/internal-fault-rules", async () =>
    InternalFaultRulesApiResponseSchema.parse({
      success: true,
      data: await adapter.getInternalFaultRules(),
    }),
  );

  app.get("/api/checkins", async (request) => {
    CheckinsQuerySchema.parse(request.query);

    return CheckinsApiResponseSchema.parse({
      success: true,
      data: await adapter.getCheckins(),
    });
  });

  app.post("/api/checkins", async (request) =>
    CheckinsApiResponseSchema.parse({
      success: true,
      data: await adapter.saveCheckin(CheckinsSubmitRequestSchema.parse(request.body)),
    }),
  );

  app.get("/api/knowledge/assets", async () =>
    KnowledgeAssetsApiResponseSchema.parse({
      success: true,
      data: await adapter.getKnowledgeAssets(),
    }),
  );

  app.get("/api/run-cycle", async () =>
    RunCycleApiResponseSchema.parse({
      success: true,
      data: await adapter.getRunCycle(),
    }),
  );

  app.get("/api/analysis/pump", async (request) => {
    const { range } = PumpAnalysisQuerySchema.parse(request.query);

    return PumpAnalysisApiResponseSchema.parse({
      success: true,
      data: await adapter.getPumpAnalysis(range),
    });
  });

  app.get("/api/analysis/cutting", async (request) => {
    const { range } = CuttingAnalysisQuerySchema.parse(request.query);

    return CuttingAnalysisApiResponseSchema.parse({
      success: true,
      data: await adapter.getCuttingAnalysis(range),
    });
  });

  app.get("/api/analysis/traction", async (request) => {
    const { range } = TractionAnalysisQuerySchema.parse(request.query);

    return TractionAnalysisApiResponseSchema.parse({
      success: true,
      data: await adapter.getTractionAnalysis(range),
    });
  });

  app.get("/api/settings", async () =>
    SettingsSnapshotApiResponseSchema.parse({
      success: true,
      data: await adapter.getSettings(),
    }),
  );

  // 必须放进子插件：根上的路由注册得比 websocket 插件加载早，会被当成普通 GET，升级永远失败
  app.register(async (live) => {
    live.get("/ws/live", { websocket: true }, (socket) => {
      const unsubscribe = adapter.subscribe((event) => {
        if (socket.readyState !== socket.OPEN) {
          return;
        }
        socket.send(
          JSON.stringify(
            LiveMessageSchema.parse({
              type: event.type,
              data: event.data,
            }),
          ),
        );
      });

      socket.on("close", unsubscribe);
      socket.on("error", () => socket.terminate());
    });
  });

  return app;
};
