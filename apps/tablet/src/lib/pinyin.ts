/**
 * 网页里的拼音输入。平板没有实体键盘，系统屏幕键盘也是关的，所以自带一个。
 * 词库 public/pinyin-dict.txt 由 tools/pinyin/build-dict.py 生成，只在第一次打开键盘时加载。
 */
export type Candidate = {
  word: string;
  /** 选它要吃掉前面几个字母 */
  used: number;
};

type Entry = { word: string; weight: number };

export class PinyinDict {
  /** 全拼 → 词（常用的在前） */
  private readonly byPinyin = new Map<string, Entry[]>();
  /** 首字母 → 词 */
  private readonly byInitials = new Map<string, Entry[]>();
  private readonly sortedKeys: string[];

  constructor(text: string) {
    for (const line of text.split("\n")) {
      const tab = line.indexOf("\t");
      if (tab <= 0 || line[0] === "#") {
        continue;
      }
      const syllables = line.slice(0, tab).split("'");
      const entries = line
        .slice(tab + 1)
        .split(" ")
        .map((item) => ({ word: item.slice(0, -1), weight: Number(item.slice(-1)) }));
      // 西安 xi'an 和 先 xian 打出来一样，合在一起
      this.add(this.byPinyin, syllables.join(""), entries);
      if (syllables.length > 1) {
        this.add(this.byInitials, syllables.map((s) => s[0]).join(""), entries);
      }
    }
    for (const list of this.byPinyin.values()) {
      list.sort((a, b) => b.weight - a.weight);
    }
    for (const list of this.byInitials.values()) {
      list.sort((a, b) => b.weight - a.weight);
    }
    this.sortedKeys = [...this.byPinyin.keys()].sort();
  }

  private add(map: Map<string, Entry[]>, key: string, entries: Entry[]) {
    const list = map.get(key);
    if (list) {
      list.push(...entries);
    } else {
      map.set(key, [...entries]);
    }
  }

  /** 以 prefix 开头、还没打完的词 */
  private completions(prefix: string, limit: number): Entry[] {
    let low = 0;
    let high = this.sortedKeys.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((this.sortedKeys[mid] ?? "") < prefix) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    const found: Entry[] = [];
    for (let i = low; i < this.sortedKeys.length; i++) {
      const key = this.sortedKeys[i] ?? "";
      if (!key.startsWith(prefix)) {
        break;
      }
      if (key.length > prefix.length) {
        found.push(...(this.byPinyin.get(key) ?? []).slice(0, 3));
      }
    }
    return found.sort((a, b) => b.weight - a.weight).slice(0, limit);
  }

  candidates(input: string, limit = 60): Candidate[] {
    const letters = input.toLowerCase();
    const result: Candidate[] = [];
    const seen = new Set<string>();
    const take = (entries: Entry[] | undefined, used: number) => {
      for (const { word } of entries ?? []) {
        if (result.length >= limit) {
          return;
        }
        if (!seen.has(word)) {
          seen.add(word);
          result.push({ word, used });
        }
      }
    };

    if (letters === "") {
      return result;
    }
    const n = letters.length;
    take(this.byPinyin.get(letters), n);
    if (n >= 2) {
      take(this.byInitials.get(letters), n);
    }
    // 只打了一个字母时补全太多太杂，只给后面的单字用
    take(this.completions(letters, n === 1 ? 24 : 12), n);
    // 一整串没有现成的词：先选前面认得的那一段，剩下的接着选
    for (let used = n - 1; used > 0; used--) {
      take(this.byPinyin.get(letters.slice(0, used)), used);
    }
    return result;
  }
}

let loading: Promise<PinyinDict> | null = null;

const fetchDictText = async () => {
  const response = await fetch("/pinyin-dict.txt");
  if (!response.ok) {
    throw new Error(`pinyin dict ${response.status}`);
  }
  return response.text();
};

/** 离线软件没有服务器可取，词库跟着页面一起打包，从这里给进来 */
let readDictText: () => Promise<string> = fetchDictText;

export const setPinyinDictSource = (read: () => Promise<string>) => {
  readDictText = read;
};

export const loadPinyinDict = (): Promise<PinyinDict> => {
  loading ??= readDictText()
    .then((text) => new PinyinDict(text))
    .catch((error: unknown) => {
      loading = null;
      throw error;
    });
  return loading;
};
