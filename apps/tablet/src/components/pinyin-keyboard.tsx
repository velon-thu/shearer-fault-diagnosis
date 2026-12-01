"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { loadPinyinDict, type PinyinDict } from "../lib/pinyin";

const LETTER_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"].map((row) => [...row]);
const DIGITS = [..."1234567890"];
const SYMBOL_ROWS = [
  ["，", "。", "：", "；", "、", "-", "/", "#", ".", "+"],
  ["(", ")", "%", "°", "Ω", "~", "="],
];

type PinyinKeyboardProps = {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (value: string) => void;
  onClose: () => void;
  /** 键盘占了多高，页面好让开 */
  onHeight: (height: number) => void;
};

/** 屏幕键盘，中文拼音 + 英文数字。光标位置跟着输入框走 */
export function PinyinKeyboard({ inputRef, value, onChange, onClose, onHeight }: PinyinKeyboardProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<number | null>(null);
  const [dict, setDict] = useState<PinyinDict | null>(null);
  const [chinese, setChinese] = useState(true);
  const [upper, setUpper] = useState(false);
  const [symbols, setSymbols] = useState(false);
  const [letters, setLetters] = useState("");

  useEffect(() => {
    let cancelled = false;
    loadPinyinDict().then(
      (loaded) => {
        if (!cancelled) {
          setDict(loaded);
        }
      },
      () => {
        // 词库没加载到：退回英文，至少数字和字母能打
        if (!cancelled) {
          setChinese(false);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    const report = () => onHeight(root.offsetHeight);
    report();
    const observer = new ResizeObserver(report);
    observer.observe(root);
    return () => {
      observer.disconnect();
      onHeight(0);
    };
  }, [onHeight]);

  // 改完值 React 会把光标放到末尾，放回该在的位置
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (input && caretRef.current !== null) {
      input.setSelectionRange(caretRef.current, caretRef.current);
      caretRef.current = null;
    }
  }, [inputRef, value]);

  const insert = (text: string) => {
    const input = inputRef.current;
    const start = input?.selectionStart ?? value.length;
    const end = input?.selectionEnd ?? start;
    caretRef.current = start + text.length;
    onChange(value.slice(0, start) + text + value.slice(end));
  };

  const backspace = () => {
    if (letters !== "") {
      setLetters(letters.slice(0, -1));
      return;
    }
    const input = inputRef.current;
    const start = input?.selectionStart ?? value.length;
    const end = input?.selectionEnd ?? start;
    if (start !== end) {
      caretRef.current = start;
      onChange(value.slice(0, start) + value.slice(end));
    } else if (start > 0) {
      // 一个字可能占两个编码单元，按字删
      const before = [...value.slice(0, start)];
      before.pop();
      const head = before.join("");
      caretRef.current = head.length;
      onChange(head + value.slice(start));
    }
  };

  const composing = chinese && dict !== null;
  const candidates = composing ? dict.candidates(letters, 200) : [];

  const pick = (index: number) => {
    const candidate = candidates[index];
    if (candidate) {
      insert(candidate.word);
      setLetters(letters.slice(candidate.used));
    }
  };

  /** 打数字、符号之前，先把没选完的拼音定下来 */
  const commitThen = (text: string) => {
    const first = candidates[0];
    const pending = letters === "" ? "" : first ? first.word + letters.slice(first.used) : letters;
    insert(pending + text);
    setLetters("");
  };

  const letter = (key: string) => {
    if (composing) {
      setLetters(letters + key);
    } else {
      insert(upper ? key.toUpperCase() : key);
    }
  };

  const switchLanguage = () => {
    if (letters !== "") {
      insert(letters);
      setLetters("");
    }
    setChinese(!chinese);
  };

  const letterKey = (key: string) => (
    <button className="fc-key" key={key} onClick={() => letter(key)} type="button">
      {!composing && upper ? key.toUpperCase() : key}
    </button>
  );

  return (
    // 拦 mousedown：点按键不夺走输入框焦点。不能拦 pointerdown，WebKit 会把触摸的点击整个吞掉
    <div className="login-osk py-osk" onMouseDown={(event) => event.preventDefault()} ref={rootRef}>
      {composing ? (
        <div className="py-bar">
          {letters === "" ? null : <span className="py-letters">{letters}</span>}
          <div className="py-candidates">
            {candidates.map((candidate, index) => (
              <button
                className="py-candidate"
                key={candidate.word}
                onClick={() => pick(index)}
                type="button"
              >
                {candidate.word}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div className="fc-keyboard">
        {/* 屏幕矮的时候数字行收起来，点 123 再出来 */}
        <div className={`fc-key-row${symbols ? "" : " py-digits"}`}>
          {DIGITS.map((key) => (
            <button className="fc-key" key={key} onClick={() => commitThen(key)} type="button">
              {key}
            </button>
          ))}
        </div>
        {symbols ? (
          <div className="fc-key-row">
            {SYMBOL_ROWS[0]?.map((key) => (
              <button className="fc-key" key={key} onClick={() => commitThen(key)} type="button">
                {key}
              </button>
            ))}
          </div>
        ) : (
          LETTER_ROWS.slice(0, 2).map((row) => (
            <div className="fc-key-row" key={row[0]}>
              {row.map(letterKey)}
            </div>
          ))
        )}
        <div className="fc-key-row">
          <button className="fc-key fc-key-wide" onClick={() => setSymbols(!symbols)} type="button">
            {symbols ? "ABC" : "123"}
          </button>
          {symbols
            ? SYMBOL_ROWS[1]?.map((key) => (
                <button className="fc-key" key={key} onClick={() => commitThen(key)} type="button">
                  {key}
                </button>
              ))
            : LETTER_ROWS[2]?.map(letterKey)}
          <button className="fc-key fc-key-wide" onClick={backspace} type="button">
            ⌫ 删除
          </button>
        </div>
        <div className="fc-key-row">
          <button className="fc-key fc-key-wide" onClick={switchLanguage} type="button">
            {chinese ? "中文" : "英文"}
          </button>
          {chinese ? null : (
            <button
              className={`fc-key fc-key-wide${upper ? " login-osk-shift-on" : ""}`}
              onClick={() => setUpper(!upper)}
              type="button"
            >
              ⇧ 大小写
            </button>
          )}
          <button
            className="fc-key py-space"
            onClick={() => (letters === "" ? insert(" ") : candidates.length > 0 ? pick(0) : commitThen(""))}
            type="button"
          >
            空格
          </button>
          <button className="fc-key fc-key-wide" onClick={onClose} type="button">
            收起键盘
          </button>
        </div>
      </div>
    </div>
  );
}
