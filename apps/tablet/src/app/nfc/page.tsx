"use client";

import type { NfcConnection, NfcTablet, NfcTagDetail, NfcWrite } from "@shearer/contracts";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { AppShell } from "@/components/app-shell";
import { useNfc } from "@/components/nfc-provider";
import { PinyinKeyboard } from "@/components/pinyin-keyboard";
import {
  NfcApiError,
  editTagText,
  fetchNfcTablets,
  fetchNfcWrite,
  fetchTagDetail,
  formatUid,
} from "@/lib/nfc";
import { applyEdit, bytesLeft, cleanEntry, toEntries, type NfcEdit } from "@/lib/nfc-text";

const ACTION_LABEL: Record<NfcConnection["action"], string> = {
  read: "读取",
  written: "改写",
  write_failed: "改写失败",
};

const RESULT_LABEL: Record<string, string> = {
  OK: "已写入",
  NO_TAG_TIMEOUT: "没等到标签",
  UID_MISMATCH: "贴的不是这张标签",
  CAPACITY_EXCEEDED: "写不下",
  TAG_READONLY: "标签不能改写",
  UNSUPPORTED_TAG: "不支持这种标签",
  WRITE_FAILED: "没写成，请重新贴上",
  VERIFY_FAILED: "没写成，请重新贴上",
  READER_UNAVAILABLE: "读卡器异常",
  CANCELLED: "已取消",
  BUSY: "正在写别的",
  INTERRUPTED: "写到一半中断了，请重新贴上",
  NO_RESPONSE: "平板没有回音",
};

const ERROR_LABEL: Record<string, string> = {
  NFC_TABLET_OFFLINE: "平板离线",
  NFC_TAG_READONLY: "标签不能改写",
  NFC_TAG_CHANGED: "标签内容已变，请重新修改",
  AUTH_UNAUTHORIZED: "请重新登录",
};

const STATE_LABEL: Record<NfcTagDetail["state"], string> = {
  ok: "没有信息",
  empty: "没有信息",
  unformatted: "未格式化",
  corrupt: "内容损坏",
  unknown: "请重新贴上标签",
};

type Notice = { tone: "ok" | "warn" | "busy"; text: string };

/** 等标签贴上再写 */
type Pending = { uid: string; base: string; text: string };

const CONFIRM_MS = 4_000;
const DONE_MS = 4_000;
const POLL_MS = 1_500;

const pad = (n: number) => String(n).padStart(2, "0");

const formatAt = (iso: string) => {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    return iso;
  }
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
};

function TabletPicker({ onPick }: { onPick: (tabletId: string) => void }) {
  const [tablets, setTablets] = useState<NfcTablet[] | null>(null);

  useEffect(() => {
    fetchNfcTablets().then(setTablets, () => setTablets([]));
  }, []);

  if (tablets === null) {
    return null;
  }
  return (
    <div className="nfc-hero">
      <div className="nfc-hero-title">{tablets.length > 0 ? "这是哪台平板" : "还没有登记平板"}</div>
      <div className="nfc-tablets nfc-hero-tablets">
        {tablets.map((item) => (
          <button
            className="nfc-tablet"
            key={item.tabletId}
            onClick={() => onPick(item.tabletId)}
            type="button"
          >
            {item.tabletId}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function NfcPage() {
  const nfc = useNfc();
  const { tablet, tabletId, lastTagUid } = nfc;
  const inputRef = useRef<HTMLInputElement>(null);
  const [detail, setDetail] = useState<NfcTagDetail | null>(null);
  const [value, setValue] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [commandId, setCommandId] = useState<string | null>(null);

  const presentUid = tablet?.tag?.uid ?? null;
  const uid = presentUid ?? lastTagUid;
  const present = uid !== null && presentUid === uid;
  const presentText = present ? (tablet?.tag?.ndef.text ?? "") : null;
  const ready = tablet?.online === true && tablet.reader === "ready";
  const busy = pending !== null || commandId !== null;

  const reload = useCallback(async () => {
    if (!uid) {
      setDetail(null);
      return;
    }
    try {
      const next = await fetchTagDetail(uid);
      setDetail(next);
    } catch {
      // 断网时留着已经看到的内容
    }
  }, [uid]);

  // 换了标签：没写完的草稿和提示都不该带过去
  useEffect(() => {
    setDetail(null);
    setSelected(null);
    setValue("");
    setConfirming(false);
    setNotice(null);
    setPending(null);
    setCommandId(null);
  }, [uid]);

  useEffect(() => {
    void reload();
  }, [reload, present, presentText]);

  const entries = detail ? toEntries(detail.text) : [];
  const entryCount = entries.length;

  // 内容变了（别处改的、刚写完的），原来选中的那条不一定还是它
  const detailText = detail?.text;
  useEffect(() => {
    setSelected(null);
    setConfirming(false);
  }, [detailText]);

  useEffect(() => {
    if (!confirming) {
      return;
    }
    const timer = window.setTimeout(() => setConfirming(false), CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  useEffect(() => {
    if (notice?.tone !== "ok") {
      return;
    }
    const timer = window.setTimeout(() => setNotice(null), DONE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const send = useCallback(
    async (job: Pending) => {
      if (!tabletId) {
        return;
      }
      setPending(null);
      setNotice({ tone: "busy", text: "正在写，别拿开" });
      try {
        const write = await editTagText(tabletId, job.uid, job.base, job.text);
        setCommandId(write.commandId);
      } catch (error) {
        const code = error instanceof NfcApiError ? error.code : "";
        if (code === "NFC_TAG_NOT_PRESENT") {
          setPending(job);
          setNotice({ tone: "busy", text: "请贴上标签" });
          return;
        }
        setNotice({ tone: "warn", text: ERROR_LABEL[code] ?? "工控机没有响应" });
        void reload();
      }
    },
    [reload, tabletId],
  );

  // 等到标签贴上就写
  useEffect(() => {
    if (pending && presentUid === pending.uid) {
      void send(pending);
    }
  }, [pending, presentUid, send]);

  const finish = useCallback(
    (write: NfcWrite) => {
      setCommandId(null);
      if (write.code === "OK") {
        setValue("");
        setSelected(null);
        setNotice({ tone: "ok", text: "已写入" });
      } else {
        setNotice({ tone: "warn", text: RESULT_LABEL[write.code ?? ""] ?? "没写成" });
      }
      void reload();
    },
    [reload],
  );

  // 结果以推送为主，推送丢了靠轮询兜底
  const pushed = nfc.write;
  useEffect(() => {
    if (!commandId) {
      return;
    }
    if (pushed?.commandId === commandId) {
      if (pushed.code !== null) {
        finish(pushed);
        return;
      }
      setNotice({
        tone: "busy",
        text: pushed.stage === "waiting_tag" ? "请贴上标签" : pushed.stage === "wrong_tag" ? "贴的不是这张标签" : "正在写，别拿开",
      });
    }
    const timer = window.setInterval(() => {
      fetchNfcWrite(commandId).then(
        (write) => {
          if (write.code !== null) {
            finish(write);
          }
        },
        () => {},
      );
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [commandId, finish, pushed]);

  const submit = (text: string) => {
    if (!uid || !detail || busy) {
      return;
    }
    setConfirming(false);
    const job = { uid, base: detail.text, text };
    if (present) {
      void send(job);
    } else {
      setPending(job);
      setNotice({ tone: "busy", text: "请贴上标签" });
    }
  };

  const draft = cleanEntry(value);
  const edit: NfcEdit | null =
    draft === "" ? null : selected === null ? { kind: "add", text: draft } : { kind: "change", index: selected, text: draft };
  const left = detail
    ? bytesLeft(detail.capacityBytes, edit ? applyEdit(entries, edit) : entries.join("\n"), detail.otherBytes)
    : 0;
  const editableTag =
    detail !== null && detail.writable && detail.state !== "unformatted" && detail.state !== "unknown";
  const editable = editableTag && !busy;
  const unchanged = selected !== null && draft === entries[selected];

  const select = (index: number) => {
    setConfirming(false);
    if (selected === index) {
      setSelected(null);
      setValue("");
    } else {
      setSelected(index);
      setValue(entries[index] ?? "");
    }
  };

  const openKeyboard = () => {
    setKeyboard(true);
    inputRef.current?.focus();
  };

  const chip = !tabletId
    ? null
    : !ready
      ? { className: "warn", text: !tablet?.online ? "平板离线" : "读卡器异常" }
      : present
        ? { className: "ok", text: "已贴上" }
        : { className: "", text: "未贴标签" };

  // 写的那一下不收键盘，免得页面跳一下
  const keyboardOpen = keyboard && uid !== null && editableTag;

  return (
    <AppShell title="NFC 标签">
      <section
        className={`page active nfc-page${keyboardOpen ? " kb" : ""}`}
        style={{ "--nfc-osk": `${keyboardHeight}px` } as CSSProperties}
      >
        {!tabletId ? (
          <TabletPicker onPick={nfc.setTabletId} />
        ) : !uid ? (
          <div className="nfc-hero">
            <svg aria-hidden="true" className="nfc-hero-icon" viewBox="0 0 24 24">
              <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5">
                <rect height="13" rx="2.6" width="9.4" x="3.2" y="5.5" />
                <path d="M6.1 12h3.6" />
                <path d="M15.6 8.6a5 5 0 0 1 0 6.8" />
                <path d="M18.4 6a8.8 8.8 0 0 1 0 12" />
              </g>
            </svg>
            <div className="nfc-hero-title">{ready ? "请贴标签" : chip?.text}</div>
          </div>
        ) : (
          <div className="nfc-columns">
            <div className="st-card nfc-col">
              <div className="st-card-head">
                <h3>最近连接</h3>
              </div>
              <ol className="nfc-history">
                {(detail?.connections ?? []).map((item) => (
                  <li className={`nfc-history-row ${item.action}`} key={item.id}>
                    <span className="nfc-history-time">{formatAt(item.at)}</span>
                    <span className="nfc-history-action">
                      {item.replayed ? "断网补传" : ACTION_LABEL[item.action]}
                    </span>
                    <span className="nfc-history-tablet">{item.tabletId}</span>
                  </li>
                ))}
              </ol>
            </div>

            <div className="st-card nfc-col">
              <div className="st-card-head">
                <h3 className="nfc-title-uid">{formatUid(uid)}</h3>
                {chip ? <span className={`st-chip ${chip.className}`}>{chip.text}</span> : null}
              </div>

              <div className="nfc-entries">
                {entryCount > 0 ? (
                  entries.map((entry, index) => (
                    <button
                      aria-pressed={selected === index}
                      className={`nfc-entry${selected === index ? " active" : ""}`}
                      disabled={!editable}
                      key={`${index}-${entry}`}
                      onClick={() => select(index)}
                      type="button"
                    >
                      {entry}
                    </button>
                  ))
                ) : detail ? (
                  <div className="nfc-empty">{STATE_LABEL[detail.state]}</div>
                ) : null}
              </div>

              {detail?.unfinished ? (
                <button
                  className="nfc-unfinished"
                  disabled={busy || detail.state === "unknown"}
                  onClick={() => submit(detail.unfinished ?? "")}
                  type="button"
                >
                  <b>上次没写完，重新写入</b>
                  <span>{toEntries(detail.unfinished).join(" / ")}</span>
                </button>
              ) : null}

              <div className="nfc-form">
                <div className="nfc-input-row">
                  <input
                    aria-label="标签信息"
                    className="nfc-input"
                    disabled={!editableTag}
                    inputMode="none"
                    maxLength={200}
                    onChange={(event) => setValue(event.target.value)}
                    onClick={openKeyboard}
                    onFocus={() => setKeyboard(true)}
                    placeholder="输入信息"
                    readOnly={busy}
                    ref={inputRef}
                    type="text"
                    value={value}
                  />
                  <span className={`nfc-left${left < 0 ? " over" : ""}`}>
                    {left < 0 ? "写不下" : `还能写 ${Math.floor(left / 3)} 字`}
                  </span>
                </div>

                <div className="nfc-actions">
                  {selected === null ? (
                    <button
                      className="nfc-button primary"
                      disabled={!editable || !edit || left < 0}
                      onClick={() => edit && submit(applyEdit(entries, edit))}
                      type="button"
                    >
                      增加
                    </button>
                  ) : (
                    <>
                      <button
                        className="nfc-button primary"
                        disabled={!editable || !edit || unchanged || left < 0}
                        onClick={() => edit && submit(applyEdit(entries, edit))}
                        type="button"
                      >
                        改动
                      </button>
                      <button
                        className={`nfc-button danger${confirming ? " confirming" : ""}`}
                        disabled={!editable}
                        onClick={() =>
                          confirming
                            ? submit(applyEdit(entries, { kind: "remove", index: selected }))
                            : setConfirming(true)
                        }
                        type="button"
                      >
                        {confirming ? "确认删除" : "删除"}
                      </button>
                      <button className="nfc-button" disabled={busy} onClick={() => select(selected)} type="button">
                        取消
                      </button>
                    </>
                  )}
                  {pending ? (
                    <button
                      className="nfc-button"
                      onClick={() => {
                        setPending(null);
                        setNotice(null);
                      }}
                      type="button"
                    >
                      不写了
                    </button>
                  ) : null}
                </div>
              </div>

              {notice ? (
                <div aria-live="polite" className={`nfc-notice ${notice.tone}`}>
                  {notice.text}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </section>

      {keyboardOpen ? (
        <PinyinKeyboard
          inputRef={inputRef}
          onChange={(next) => {
            if (!busy) {
              setValue(next);
            }
          }}
          onClose={() => {
            setKeyboard(false);
            inputRef.current?.blur();
          }}
          onHeight={setKeyboardHeight}
          value={value}
        />
      ) : null}
    </AppShell>
  );
}
