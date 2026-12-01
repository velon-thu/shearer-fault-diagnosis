"use client";

import {
  ApiErrorResponseSchema,
  NfcTabletIdSchema,
  NfcTabletsResponseSchema,
  NfcTagDetailSchema,
  NfcWriteSchema,
  createApiSuccessResponseSchema,
  type NfcTablet,
  type NfcTagDetail,
  type NfcWrite,
} from "@shearer/contracts";
import { resolveHttpBase } from "@/lib/api-base";
import { getStoredAccessToken } from "@/lib/auth";

const TabletsApiResponseSchema = createApiSuccessResponseSchema(NfcTabletsResponseSchema);

const DetailApiResponseSchema = createApiSuccessResponseSchema(NfcTagDetailSchema);
const WriteApiResponseSchema = createApiSuccessResponseSchema(NfcWriteSchema);

/** 工控机明确拒绝，带原因代码；别的异常（断网等）没有代码 */
export class NfcApiError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const call = async (path: string, body?: unknown): Promise<unknown> => {
  const response = await fetch(`${resolveHttpBase()}/api/nfc${path}`, {
    method: body === undefined ? "GET" : "POST",
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${getStoredAccessToken() ?? ""}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: unknown = await response.json();
  if (!response.ok) {
    const parsed = ApiErrorResponseSchema.safeParse(json);
    throw new NfcApiError(parsed.success ? parsed.data.error.code : "UNKNOWN");
  }
  return json;
};

/**
 * 这个浏览器开在哪台平板上。要人在设置里选一次，不自动猜：
 * 按 IP 认会错（平板有线、WiFi 两个地址），默认选中又会让办公室电脑跟着弹窗。
 */
const TABLET_KEY = "shearer.nfc.tabletId";

export const getStoredTabletId = (): string | null => {
  try {
    const parsed = NfcTabletIdSchema.safeParse(window.localStorage.getItem(TABLET_KEY));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

export const storeTabletId = (tabletId: string | null) => {
  try {
    if (tabletId) {
      window.localStorage.setItem(TABLET_KEY, tabletId);
    } else {
      window.localStorage.removeItem(TABLET_KEY);
    }
  } catch {
    // 存不了就只在本次打开期间有效
  }
};

export const fetchNfcTablets = async (): Promise<NfcTablet[]> =>
  TabletsApiResponseSchema.parse(await call("/tablets")).data.tablets;

export const fetchTagDetail = async (uid: string): Promise<NfcTagDetail> =>
  DetailApiResponseSchema.parse(await call(`/tags/${uid}`)).data;

export const editTagText = async (
  tabletId: string,
  uid: string,
  base: string,
  text: string,
): Promise<NfcWrite> =>
  WriteApiResponseSchema.parse(await call(`/tablets/${tabletId}/tags/${uid}/text`, { base, text })).data;

export const fetchNfcWrite = async (commandId: string): Promise<NfcWrite> =>
  WriteApiResponseSchema.parse(await call(`/writes/${commandId}`)).data;

/** 04007384 → 04 00 73 84，方便人核对 */
export const formatUid = (uid: string) => uid.replace(/(..)(?=.)/g, "$1 ");
