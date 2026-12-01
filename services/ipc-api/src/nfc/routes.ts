import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import {
  ApiErrorResponseSchema,
  NfcSubscribeSchema,
  NfcTabletSchema,
  NfcTabletsResponseSchema,
  NfcTagDetailSchema,
  NfcTagEventsResponseSchema,
  NfcTextEditRequestSchema,
  NfcWriteRequestSchema,
  NfcWriteSchema,
  createApiSuccessResponseSchema,
} from "@shearer/contracts";
import { tagDetail } from "./detail";
import { NfcHub } from "./hub";
import { NfcStore } from "./store";
import { textRecord } from "./text";

const TabletsApiResponseSchema = createApiSuccessResponseSchema(NfcTabletsResponseSchema);
const TabletApiResponseSchema = createApiSuccessResponseSchema(NfcTabletSchema);
const EventsApiResponseSchema = createApiSuccessResponseSchema(NfcTagEventsResponseSchema);
const DetailApiResponseSchema = createApiSuccessResponseSchema(NfcTagDetailSchema);
const WriteApiResponseSchema = createApiSuccessResponseSchema(NfcWriteSchema);

const SUBSCRIBE_TIMEOUT_MS = 10_000;

type Options = {
  db: DatabaseSync;
  /** 登录令牌 → 用户名；无效返回 null */
  authenticate: (token: string) => string | null;
};

const EDIT_ERRORS = {
  offline: ["NFC_TABLET_OFFLINE", "平板不在线"],
  no_tag: ["NFC_TAG_NOT_PRESENT", "请贴上这张标签"],
  read_only: ["NFC_TAG_READONLY", "标签不能改写"],
  changed: ["NFC_TAG_CHANGED", "标签内容已经变了"],
} as const;

const bearer = (header?: string) => /^Bearer (\S+)$/.exec(header ?? "")?.[1] ?? null;

const fail = (code: string, message: string) =>
  ApiErrorResponseSchema.parse({ success: false, error: { code, message } });

/** 必须在 @fastify/websocket 注册之后，作为子插件注册 */
export const nfcRoutes = async (app: FastifyInstance, { db, authenticate }: Options) => {
  const store = new NfcStore(db);
  const hub = new NfcHub(store, {
    info: (message) => app.log.info(message),
    warn: (message) => app.log.warn(message),
  });
  app.addHook("onClose", async () => hub.close());

  // 平板小助手。密钥在握手时就校验，不对不升级
  app.get(
    "/ws/nfc-agent",
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const key = bearer(request.headers.authorization);
        if (!key || !store.tabletByKey(key)) {
          await reply.code(401).send(fail("NFC_AGENT_UNAUTHORIZED", "agentKey 无效"));
        }
      },
    },
    (socket, request) => {
      const key = bearer(request.headers.authorization);
      const tabletId = key ? store.tabletByKey(key) : null;
      if (!tabletId) {
        socket.close(4401);
        return;
      }
      hub.attachAgent(socket, tabletId);
    },
  );

  // 网页。浏览器的 WebSocket 带不了请求头，令牌放第一条消息里
  app.get("/ws/nfc", { websocket: true }, (socket) => {
    const timer = setTimeout(() => socket.close(4401, "subscribe timeout"), SUBSCRIBE_TIMEOUT_MS);
    socket.on("close", () => {
      clearTimeout(timer);
      hub.unsubscribe(socket);
    });
    socket.on("error", () => socket.terminate());
    socket.on("message", (raw: Buffer) => {
      let json: unknown = null;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        // 落到下面的校验失败
      }
      const parsed = NfcSubscribeSchema.safeParse(json);
      if (!parsed.success) {
        socket.close(4400, "bad subscribe");
        return;
      }
      if (!authenticate(parsed.data.token)) {
        socket.close(4401, "unauthorized");
        return;
      }
      if (!store.tabletIds().includes(parsed.data.tabletId)) {
        socket.close(4404, "unknown tablet");
        return;
      }
      clearTimeout(timer);
      hub.unsubscribe(socket);
      hub.subscribe(socket, parsed.data.tabletId);
    });
  });

  await app.register(
    async (api) => {
      api.addHook("preHandler", async (request, reply) => {
        const token = bearer(request.headers.authorization);
        if (!token || !authenticate(token)) {
          await reply.code(401).send(fail("AUTH_UNAUTHORIZED", "当前登录状态无效，请重新登录。"));
        }
      });

      const known = (tabletId: string) => store.tabletIds().includes(tabletId);

      api.get("/tablets", async () =>
        TabletsApiResponseSchema.parse({ success: true, data: { tablets: hub.tablets() } }),
      );

      api.get("/tablets/:tabletId", async (request, reply) => {
        const { tabletId } = request.params as { tabletId: string };
        if (!known(tabletId)) {
          return reply.code(404).send(fail("NFC_TABLET_NOT_FOUND", `未登记的平板 ${tabletId}`));
        }
        return TabletApiResponseSchema.parse({ success: true, data: hub.tablet(tabletId) });
      });

      api.get("/tablets/:tabletId/events", async (request, reply) => {
        const { tabletId } = request.params as { tabletId: string };
        if (!known(tabletId)) {
          return reply.code(404).send(fail("NFC_TABLET_NOT_FOUND", `未登记的平板 ${tabletId}`));
        }
        const limit = Math.trunc(Number((request.query as { limit?: string }).limit ?? 50));
        return EventsApiResponseSchema.parse({
          success: true,
          data: { events: store.recentTagEvents(tabletId, Math.min(200, Math.max(1, limit || 50))) },
        });
      });

      api.post("/tablets/:tabletId/writes", async (request, reply) => {
        const { tabletId } = request.params as { tabletId: string };
        if (!known(tabletId)) {
          return reply.code(404).send(fail("NFC_TABLET_NOT_FOUND", `未登记的平板 ${tabletId}`));
        }
        const parsed = NfcWriteRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send(fail("NFC_BAD_REQUEST", parsed.error.issues[0]?.message ?? "请求格式不对"));
        }
        const { uid, text, records, timeoutMs } = parsed.data;
        const token = bearer(request.headers.authorization);
        const write = hub.requestWrite({
          tabletId,
          uid,
          records: records ?? [textRecord(text ?? "")],
          timeoutMs,
          requestedBy: token ? authenticate(token) : null,
        });
        if (!write) {
          return reply.code(409).send(fail("NFC_TABLET_OFFLINE", "平板不在线"));
        }
        return WriteApiResponseSchema.parse({ success: true, data: write });
      });

      api.get("/tags/:uid", async (request, reply) => {
        const detail = tagDetail(store, (request.params as { uid: string }).uid);
        if (!detail) {
          return reply.code(404).send(fail("NFC_TAG_NOT_FOUND", "没有这张标签的记录"));
        }
        return DetailApiResponseSchema.parse({ success: true, data: detail });
      });

      api.post("/tablets/:tabletId/tags/:uid/text", async (request, reply) => {
        const { tabletId, uid } = request.params as { tabletId: string; uid: string };
        if (!known(tabletId)) {
          return reply.code(404).send(fail("NFC_TABLET_NOT_FOUND", `未登记的平板 ${tabletId}`));
        }
        const parsed = NfcTextEditRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send(fail("NFC_BAD_REQUEST", parsed.error.issues[0]?.message ?? "请求格式不对"));
        }
        const token = bearer(request.headers.authorization);
        const result = hub.editText({
          tabletId,
          uid,
          ...parsed.data,
          requestedBy: token ? authenticate(token) : null,
        });
        if (typeof result === "string") {
          const [code, message] = EDIT_ERRORS[result];
          return reply.code(409).send(fail(code, message));
        }
        return WriteApiResponseSchema.parse({ success: true, data: result });
      });

      api.get("/writes/:commandId", async (request, reply) => {
        const write = store.getWrite((request.params as { commandId: string }).commandId);
        if (!write) {
          return reply.code(404).send(fail("NFC_WRITE_NOT_FOUND", "没有这条写入"));
        }
        return WriteApiResponseSchema.parse({ success: true, data: write });
      });

      api.post("/writes/:commandId/cancel", async (request, reply) => {
        const write = hub.cancelWrite((request.params as { commandId: string }).commandId);
        if (!write) {
          return reply.code(404).send(fail("NFC_WRITE_NOT_FOUND", "没有这条写入"));
        }
        return WriteApiResponseSchema.parse({ success: true, data: write });
      });
    },
    { prefix: "/api/nfc" },
  );
};
