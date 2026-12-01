#!/usr/bin/env python3
"""生成网页拼音键盘用的词库 apps/tablet/public/pinyin-dict.txt

  python3 tools/pinyin/build-dict.py rawdict_utf16_65105_freq.txt

通用词来自 Android 开源项目 PinyinIME（Apache License 2.0）：
  https://android.googlesource.com/platform/packages/inputmethods/PinyinIME  jni/data/
现场词来自同目录 mine-words.txt。

输出每行：音节'音节<TAB>词1权重 词2权重…  权重是一位数字 0~9，越大越常用；现场词固定 9。
只保留 GB2312 里的字，生僻字现场用不上，还会把常用字挤到后面。
"""
import collections, math, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "..", "apps", "tablet", "public", "pinyin-dict.txt")


def in_gb2312(word):
    try:
        word.encode("gb2312")
        return True
    except UnicodeEncodeError:
        return False


table = collections.defaultdict(dict)
for line in open(sys.argv[1], encoding="utf-16"):
    parts = line.split()
    if len(parts) < 4 or not in_gb2312(parts[0]):
        continue
    word, freq, syllables = parts[0], float(parts[1]), parts[3:]
    if len(word) != len(syllables):
        continue
    weight = min(8, max(0, int(math.log(freq + 1, 5.5))))
    key = "'".join(syllables)
    old = table[key].get(word)
    table[key][word] = max(freq, old[0] if old else 0), weight

for line in open(os.path.join(HERE, "mine-words.txt"), encoding="utf-8"):
    parts = line.split()
    if not parts or parts[0].startswith("#"):
        continue
    word, syllables = parts[-1], parts[:-1]
    assert len(word) == len(syllables), line
    # 单字只提到同音字最前，不按现场词加权，免得压过别的常用字的整词
    table["'".join(syllables)][word] = float("inf"), 9

with open(OUT, "w", encoding="utf-8") as f:
    f.write("# 通用词：Android Open Source Project PinyinIME, Apache License 2.0\n")
    for key in sorted(table):
        words = sorted(table[key].items(), key=lambda kv: -kv[1][0])
        f.write(key + "\t" + " ".join(f"{w}{v[1]}" for w, v in words) + "\n")
print(len(table), "个读音", sum(map(len, table.values())), "个词", os.path.getsize(OUT), "字节")
