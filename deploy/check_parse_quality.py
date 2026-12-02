# -*- coding: utf-8 -*-
"""解析质量核对工具（2026-12-02 报障沉淀）：量化「解析器有没有把原文读丢」。

核心方法论：**判断解析器好坏不能只看切片数，要看切片总字数**。
结构模板（manual/laws/paper）切得更整、片更大，切片数天然比 general 少，但字数应基本一致；
而 qa 这类「按格式配对」的解析器一旦格式判错，会**静默丢弃**不匹配的正文——切片数可能反而更多，
字数却掉一大截。本轮实测：GPT-3 判 qa 后 553 片仅 54114 字，general 355 片有 281990 字（丢 81%）。

用法：
  python check_parse_quality.py <dsA> [dsB]        # 两库同名文档逐篇对比；只给一个库则单库盘点
  python check_parse_quality.py <dsA> --names 01_,04_   # 只看指定前缀
判读：字数保留率 <90% 标 ⚠ 疑似丢内容；未解析（0 切片）标 ✗ 必须补解析。
"""
import json
import statistics
import sys
import urllib.request

BASE = "http://127.0.0.1:8400"


def req(path):
    return json.load(urllib.request.urlopen(urllib.request.Request(BASE + path), timeout=180))


def list_docs(ds):
    out, page = [], 1
    while True:
        d = req(f"/api/v1/datasets/{ds}/documents?page={page}&page_size=100")["data"]
        arr = d.get("docs") or []
        out += arr
        if not arr or len(out) >= (d.get("total") or 0):
            break
        page += 1
    return out


def all_chunks(ds, doc):
    out, page = [], 1
    while True:
        d = req(f"/api/v1/datasets/{ds}/documents/{doc}/chunks?page={page}&page_size=100")["data"]
        arr = d.get("chunks") or []
        out += arr
        if not arr or len(out) >= (d.get("total") or 0):
            break
        page += 1
    return out


def measure(ds, d):
    if not d.get("chunk_count"):
        return {"n": 0, "chars": 0, "med": 0, "unparsed": True}
    ch = all_chunks(ds, d["id"])
    lens = [len(str(x.get("content") or x.get("content_with_weight") or "")) for x in ch]
    return {"n": len(ch), "chars": sum(lens), "med": statistics.median(lens) if lens else 0,
            "min": min(lens) if lens else 0, "unparsed": False}


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    prefixes = None
    for i, a in enumerate(sys.argv):
        if a == "--names" and i + 1 < len(sys.argv):
            prefixes = sys.argv[i + 1].split(",")
    if not args:
        print(__doc__)
        return
    a = args[0]
    da = {d["name"]: d for d in list_docs(a)}
    if len(args) < 2:
        print(f"单库盘点 {a}")
        bad = 0
        for name, d in sorted(da.items()):
            if prefixes and not any(name.startswith(p) for p in prefixes):
                continue
            m = measure(a, d)
            flag = "✗ 未解析" if m["unparsed"] else ""
            if m["unparsed"]:
                bad += 1
            print(f'{name[:34]:<36} parser={str(d.get("parser_id")):<8} n={m["n"]:<5} 总字={m["chars"]:<7} 中位={m["med"]:<6.0f} {flag}')
        print(f"\n未解析 {bad} 篇" + ("（必须补解析，否则这些文档的考题全错）" if bad else ""))
        return

    b = args[1]
    db = {d["name"]: d for d in list_docs(b)}
    print(f"A={a}\nB={b}\n")
    suspects = []
    for name in sorted(set(da) & set(db)):
        if prefixes and not any(name.startswith(p) for p in prefixes):
            continue
        ma, mb = measure(a, da[name]), measure(b, db[name])
        keep = (ma["chars"] / mb["chars"]) if mb["chars"] else None
        flag = ""
        if ma["unparsed"]:
            flag = "✗ A 未解析"
            suspects.append((name, "A 未解析"))
        elif keep is not None and keep < 0.9:
            flag = f"⚠ 字数仅保留 {keep * 100:.0f}%，疑似丢内容"
            suspects.append((name, flag))
        print(f'{name[:32]:<34} A[{str(da[name].get("parser_id")):<7}] n={ma["n"]:<5} 字={ma["chars"]:<7} 中位={ma["med"]:<5.0f}'
              f' | B[{str(db[name].get("parser_id")):<7}] n={mb["n"]:<5} 字={mb["chars"]:<7} {flag}')
    only_a = sorted(set(da) - set(db))
    only_b = sorted(set(db) - set(da))
    if only_a:
        print(f"\n仅 A 有：{', '.join(only_a)}")
    if only_b:
        print(f"仅 B 有：{', '.join(only_b)}")
    print(f"\n疑似问题 {len(suspects)} 篇" + ("：" if suspects else "（解析层无丢内容）"))
    for n, why in suspects:
        print(f"  - {n}：{why}")


if __name__ == "__main__":
    main()