import type { NfcTagDetail, NfcWrite } from "@shearer/contracts";

/** 数据从哪来：网页走工控机，平板离线软件走本机小助手。界面和规则两边共用 */
export type NfcSource = {
  /** 读卡器能用了没有 */
  ready: boolean;
  /** ready 为 false 时显示什么 */
  notReadyText: string;
  /** 正贴着的标签 */
  presentUid: string | null;
  /** 最近一次碰的标签，拿开了也留着 */
  lastTagUid: string | null;
  /** 有任何动静它就变，页面据此重新取详情 */
  version: unknown;
  /** 最近一条写入的进展 */
  write: NfcWrite | null;
  fetchDetail: (uid: string) => Promise<NfcTagDetail>;
  /** 返回命令编号；被拒绝时抛 NfcRefusedError */
  edit: (uid: string, base: string, text: string) => Promise<string>;
  fetchWrite: (commandId: string) => Promise<NfcWrite>;
};

/** 明确拒绝，带原因代码；别的异常（断网等）没有代码 */
export class NfcRefusedError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
