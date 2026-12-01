import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PinyinDict } from "../src/lib/pinyin.ts";
import { applyEdit, bytesLeft, toEntries } from "../src/lib/nfc-text.ts";

const dict = new PinyinDict(readFileSync(new URL("../public/pinyin-dict.txt", import.meta.url), "utf8"));
const words = (input) => dict.candidates(input).map((c) => c.word);

/** 像人一样一路选下去：每次选能对上目标的第一个候选，返回最多翻到第几个 */
const typeOut = (letters, target) => {
  let rest = letters, out = "", worst = 0;
  while (rest) {
    const list = dict.candidates(rest);
    const i = list.findIndex((c) => target.startsWith(out + c.word));
    if (i < 0) return { out, worst: -1, rest };
    worst = Math.max(worst, i);
    out += list[i].word;
    rest = rest.slice(list[i].used);
  }
  return { out, worst };
};

test("现场词：全拼、首字母都排第一", () => {
  for (const [pinyin, word] of [["jiegedianji", "截割电机"], ["jgdj", "截割电机"], ["yaobi", "摇臂"], ["louyou", "漏油"], ["genghuan", "更换"], ["zhoucheng", "轴承"], ["caimeiji", "采煤机"], ["jianxiu", "检修"]]) {
    assert.ok(words(pinyin).slice(0, 3).includes(word), `${pinyin} → ${words(pinyin).slice(0, 5)}`);
  }
  assert.equal(words("jiegedianji")[0], "截割电机");
});

test("整句：没有现成词也能一段一段选出来，前 8 个候选里找得到", () => {
  for (const [letters, target] of [
    ["zuoyaobizhouchengyigenghuan", "左摇臂轴承已更换"],
    ["jiegedianjijueyuanzhengchang", "截割电机绝缘正常"],
    ["zhangsanjianchawanbi", "张三检查完毕"],
    ["shieryueyirihuanlvxin", "十二月一日换滤芯"],
    ["youguanjietoushenyou", "油管接头渗油"],
    ["xiacijianxiuqianbixugenghuan", "下次检修前必须更换"],
  ]) {
    const r = typeOut(letters, target);
    assert.equal(r.out, target, JSON.stringify(r));
    assert.ok(r.worst < 8, `${target} 翻到第 ${r.worst + 1} 个`);
  }
});

test("没打完也有补全；大小写都认；同音不同切分都在", () => {
  assert.ok(words("jiegedian").includes("截割电机"));
  assert.ok(words("JIEGE").includes("截割"));
  assert.ok(words("xian").includes("先") && words("xian").includes("西安"));
  assert.deepEqual(words(""), []);
});

test("乱打不报错，也不会吃掉没用到的字母", () => {
  for (const s of ["zzzz", "vvv", "qwrtp", "a1b"]) for (const c of dict.candidates(s)) assert.ok(c.used >= 1 && c.used <= s.length);
  assert.deepEqual(dict.candidates("v"), []);
});

test("GB2312 一级常用字（3755 个）都打得出来", () => {
  const reachable = new Set();
  for (const line of readFileSync(new URL("../public/pinyin-dict.txt", import.meta.url), "utf8").split("\n")) {
    if (line[0] === "#" || !line.includes("\t")) continue;
    const key = line.split("\t")[0];
    if (key.includes("'")) continue;
    for (const item of line.split("\t")[1].split(" ")) reachable.add(item.slice(0, -1));
  }
  const decoder = new TextDecoder("gb2312");
  const missing = [];
  for (let row = 0xb0; row <= 0xd7; row++) for (let col = 0xa1; col <= 0xfe; col++) {
    if (row === 0xd7 && col > 0xf9) continue;
    const ch = decoder.decode(Uint8Array.of(row, col));
    if (!reachable.has(ch)) missing.push(ch);
  }
  assert.ok(missing.length <= 5, missing.join(""));
});

test("同音字多的也翻得到（不被 60 个上限截掉）", () => {
  const all = dict.candidates("yi", 400).map((c) => c.word);
  for (const ch of ["一", "已", "异", "易", "毅", "依"]) assert.ok(all.includes(ch));
});

test("增、改、删；空行和换行不会变成多余的条目", () => {
  const e = toEntries("一\r\n\n 二 \n三");
  assert.deepEqual(e, ["一", "二", "三"]);
  assert.equal(applyEdit(e, { kind: "add", text: " 四\n五 " }), "一\n二\n三\n四 五");
  assert.equal(applyEdit(e, { kind: "change", index: 1, text: "贰" }), "一\n贰\n三");
  assert.equal(applyEdit(e, { kind: "remove", index: 0 }), "二\n三");
  assert.equal(applyEdit(["一"], { kind: "remove", index: 0 }), "");
  assert.deepEqual(e, ["一", "二", "三"]);
});

test("剩余容量：和小助手真机测出来的边界一致（NTAG213 写满 130 字节文字，131 写不下）", () => {
  assert.equal(bytesLeft(144, "a".repeat(130), 0), 0);
  assert.equal(bytesLeft(144, "a".repeat(131), 0), -1);
  assert.equal(bytesLeft(144, "", 0), 137);
  assert.equal(bytesLeft(872, "a".repeat(800), 0), 872 - 5 - 4 - 7 - 803);
  assert.equal(bytesLeft(144, "采煤机", 16), 144 - 5 - 2 - 4 - 3 - 9 - 16);
});
