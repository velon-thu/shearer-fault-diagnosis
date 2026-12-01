import { NFC_CONNECTIONS, nfcTagDetail, type NfcTagDetail } from "@shearer/contracts";
import type { NfcStore } from "./store";

/** 补传的到得晚，多取一些再按发生时间排 */
const FETCH = NFC_CONNECTIONS * 5;

export const tagDetail = (store: NfcStore, uid: string): NfcTagDetail | null =>
  nfcTagDetail(uid, store.tagEventsOf(uid, FETCH), store.finishedWritesOf(uid, FETCH));
