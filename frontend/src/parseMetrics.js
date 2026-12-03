// 解析质量四指标 —— 照 OmniDocBench（CVPR 2025，arXiv 2412.07626，Apache-2.0）口径拆分。
//
// 【为什么必须拆】原实现只有一个「最长连续子串」指标，把「字丢没丢」和「顺序对不对」
// 混为一谈，导致大量冤案（2026-12-02 实测）：
//   R-010 BERT 参数：PDF 双栏把 "BERT" 与 "BASE" 拆到两行、中间插入左栏句子、
//         "Parameters" 断成 "Param-"+"eters" —— 一个字没丢，却被判「考卷依据有误」。
//   P-007 GPT-4 局限性：脚注整段插进 "does not learn" 与 "from experience" 之间 —— 同上。
// OmniDocBench 把阅读顺序单列一项指标（reading_order: Edit_dist），正是为此。
//
// 【四项指标】每项独立回答一个问题，互不掩盖：
//   1. textCoverage  字覆盖率   —— 依据里的字，有多少能在目标文本里找到（不管顺序）
//   2. textEdit      文本编辑距离 —— 最佳匹配段落与依据的差异程度（越低越好）
//   3. orderEdit     阅读顺序编辑距离 —— 命中片段的先后次序是否被打乱（越低越好）
//   4. tableTeds     表格结构相似度 —— 依据含表格时，行列结构是否保住（越高越好）
// 公式指标 OmniDocBench 用 CDM（需 TeX 全家桶），此处以编辑距离代替，零环境依赖。
//
// 判读原则：先看「字在不在」（coverage），再看「顺序对不对」（order）。
// 字基本都在 + 顺序乱 = 阅读顺序错乱（解析问题，可修），不是考卷的错。

// ---------- 归一化 ----------
// 去 HTML 标签：laws/manual 等结构模板把表格存成 <table><tr><td>，标签字母不是标点，
// 不去掉会「内容明明在库却判缺失」（艾艾精工持股表实测踩到）。
// NFKC 拆连体字（2026-12-03 与后端 _ev_norm 同口径）：英文学术 PDF 的 fi/fl 印成
// 单字符 ﬁ/ﬂ，引文写正常字母，不拆平会"内容明明在库却判缺失"。
export const normText = (s) => String(s || '')
  .replace(/<[^>]+>/g, ' ')
  .normalize('NFKC')
  // 断行连字符还原（与后端 _ev_norm 同口径）：双栏 PDF 把 objective 断成 ob-\njective
  .replace(/([A-Za-z])-\s*\n\s*([A-Za-z])/g, '$1$2')
  // 脚注编号剔除（与后端同口径）：公报"人口[5]140828"的 [5] 是上标脚注
  .replace(/\[\d{1,3}\]/g, '')
  .replace(/[，。？！；：、（）()\[\]【】《》〈〉「」『』"'""''·…—\-\s]/g, '')
  .replace(/,/g, '')
  .toLowerCase();

// 判断依据是否含表格特征（多行多列 / HTML 表格 / 制表符分隔）
export function looksLikeTable(raw) {
  const s = String(raw || '');
  if (/<table[\s>]/i.test(s)) return true;
  const lines = s.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length >= 2 && lines.filter((l) => /\t|；|\|/.test(l)).length >= 2) return true;
  // 形如「A ... 12.3；B ... 45.6」的摘写型表格行
  return /[；;|]/.test(s) && /\d/.test(s) && /\.\.\.|…/.test(s);
}

// ---------- 1. 字覆盖率（不管顺序）----------
// 回答「依据里的字，有多少能在目标文本里找到」，完全不受阅读顺序影响。
//
// 【双通道，缺一不可】（2026-12-02 实测标定）
//   通道A 整词命中：按【原始空格】切词后归一化，整词能在目标里找到 → 全额计分。
//     ⚠️ 必须在 normText 之前切词。上一版先 normText 删掉所有空格、再用
//     /[a-z0-9]{2,}/ 切「词」，切出来的是整条 evidence 一个巨串
//     （实测 "gpt4hassimilarlimitationstoearliergptmodels"），整词匹配从未生效，
//     等价于「整串包含」，冤案照旧。
//   通道B 字符 n-gram 部分计分：整词没中时按 N=3 字符滑窗算命中比例，
//     按该比例给这个词部分分。治的是「词本身被版面劈开」：
//       Parameters → "Param-" + "eters"（断词连字符）
//       BERTBASE   → "BERT" + "BASE"（下标另起一行，中间还插了左栏句子）
//     这类噪声一个字没丢，只是词内被插了东西，整词匹配必然判死。
//
// 【为什么 N=3】实测三题（fixtures/verdict_cases.json）：
//   N=3 → R-010 94.2% / P-007 99.1% / R-008 33.4%（真缺字，仍被正确识别）
//   N=4 → R-010 88.8% / P-007 98.8% / R-008 28.6%
//   N=6 → R-010 66%   / P-007 93%   / R-008 14%
//   N 越大对「词内插入」越敏感，冤案复发；N=3 时真丢字/无关文本仍分别是
//   42% / 0%，判别力没有损失。故取 3。
//
// 入参是【原始文本】而非归一化串：通道A 需要原始空格来切词。
export const COV_N = 3;

export function textCoverage(rawEv, rawLib) {
  const evN = normText(rawEv), libN = normText(rawLib);
  if (!evN || !libN) return { rate: 0, hitChars: 0, total: evN.length, miss: [] };
  if (libN.includes(evN)) return { rate: 1, hitChars: evN.length, total: evN.length, miss: [] };

  const toks = String(rawEv).replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean);
  let hitChars = 0, total = 0;
  const miss = [];
  for (const t of toks) {
    const w = normText(t);
    if (!w) continue;                                        // 纯标点 token 不进分母
    total += w.length;
    if (libN.includes(w)) { hitChars += w.length; continue; } // 通道A：整词命中
    if (w.length < COV_N) { miss.push(t); continue; }         // 太短，无从部分计分
    let h = 0, g = 0;                                        // 通道B：字符 n-gram
    for (let i = 0; i + COV_N <= w.length; i++) {
      g++;
      if (libN.includes(w.slice(i, i + COV_N))) h++;
    }
    const r = g ? h / g : 0;
    hitChars += w.length * r;
    if (r < 0.9) miss.push(`${t}(${(r * 100).toFixed(0)}%)`);
  }
  if (!total) {
    const ok = libN.includes(evN);
    return { rate: ok ? 1 : 0, hitChars: ok ? evN.length : 0, total: evN.length, miss: ok ? [] : [evN] };
  }
  return { rate: hitChars / total, hitChars, total, miss: [...new Set(miss)].slice(0, 12) };
}

// ---------- 2. 归一化编辑距离 ----------
// OmniDocBench 的 Normalized Edit Distance：editDistance / max(len)。
// 全量 DP 对长文本是 O(n*m)，这里只在「候选窗口」上算（先用最长命中片段定位），
// 窗口取依据长度的 1.6 倍，够覆盖插入的脚注/邻栏噪声。
export function editDistance(a, b) {
  const n = a.length, m = b.length;
  if (!n) return m;
  if (!m) return n;
  let prev = new Array(m + 1);
  let cur = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const cost = ai === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[m];
}

// 在目标文本里找与依据最接近的窗口，返回归一化编辑距离（0=完全一致，1=完全不同）
export function textEditDistance(evN, libN, anchorFrag) {
  if (!evN || !libN) return 1;
  if (libN.includes(evN)) return 0;
  const L = evN.length;
  const win = Math.min(libN.length, Math.ceil(L * 1.6) + 40);
  // 候选起点：锚点片段附近 + 首词出现处（最多 6 个，控制开销）
  const starts = new Set();
  if (anchorFrag) {
    const at = libN.indexOf(anchorFrag);
    if (at >= 0) { starts.add(Math.max(0, at - Math.ceil(L * 0.3))); starts.add(Math.max(0, at - 10)); }
  }
  const head = evN.slice(0, Math.min(8, L));
  let from = 0;
  for (let k = 0; k < 4; k++) {
    const at = libN.indexOf(head, from);
    if (at < 0) break;
    starts.add(Math.max(0, at - 10));
    from = at + 1;
  }
  if (!starts.size) starts.add(0);
  let best = 1;
  for (const s of [...starts].slice(0, 6)) {
    const seg = libN.slice(s, s + win);
    const d = editDistance(evN, seg) / Math.max(L, seg.length || 1);
    if (d < best) best = d;
    if (best === 0) break;
  }
  return best;
}

// ---------- 3. 阅读顺序编辑距离 ----------
// 把依据切成有序片段，看它们在目标文本里的出现位置是否单调递增。
// 乱序程度 = 位置序列的归一化「逆序」代价。双栏交错/脚注插入会在这里暴露，
// 而字覆盖率不受影响 —— 这正是区分「丢字」与「乱序」的关键。
//
// 【片段必须落在词边界上】上一版按 12 字硬切，片段会跨越词与词的接缝
// （如 "...bert" + "base..."），而源文件里这两个词被拆到不同行、中间插了邻栏句子，
// 于是片段整体找不到 → 被算成「乱序」，把「词内插入」误记到顺序账上。
// 改为：先按原始空格切词、贪心合并成 ~12 字的片段，保证不跨词接缝；
// 中文长串（无空格）内部再按 12 字切。
// 片段目标长度：12 字（词边界贪心合并）。
// 不靠「加长片段」防伪——实测 24 字会把短片段用例整个滤掉、真乱序反而漏判。
// 防伪交给「锚定窗口 + 窗口内唯一出现」两道防线（见 orderEditDistance）。
export const ORDER_MIN_LEN = 12;

export function orderPieces(rawEv, minLen = ORDER_MIN_LEN) {
  const toks = String(rawEv || '').replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean);
  const out = [];
  let buf = '';
  const flush = () => { const n = normText(buf); if (n.length >= 6) out.push(n); buf = ''; };
  for (const t of toks) {
    const w = normText(t);
    if (!w) continue;
    if (w.length >= minLen) {                   // 超长 token（多为中文整句）单独切
      flush();
      for (let i = 0; i + 6 <= w.length; i += minLen) out.push(w.slice(i, i + minLen));
      continue;
    }
    if (normText(buf + ' ' + w).length > minLen) flush();
    buf += (buf ? ' ' : '') + t;
  }
  flush();
  return out;
}

// 🔴【必须锚定 + 去歧义，否则伪造乱序】（2026-12-02 实测差点冤枉解析器）
// 直接在全库文本上 indexOf 取「第一次出现」是错的：英文短片段如 "labelers"、
// "instructgpt"、"withhuman" 在论文里满篇都是，第一次出现往往在别的段落，
// 位置序列自然乱 → 算出 51% 逆序，判「阅读顺序错乱」。
// 实测 45 题卷那 9 道「顺序错乱」题，命中片段里重复出现的占 7/11、14/16、18/21，
// 全是这种假阳性。两道防线：
//   ①锚定：只在「最长连续命中片段」附近的窗口里找（那里才是这段原文真正所在）
//   ②去歧义：窗口内出现 ≥2 次的片段一律弃用（无法确定指的是哪一处）
// 注意：不要改用「加长片段」来防伪——实测 24 字门槛会把短片段用例整个滤掉，
// 真乱序反而漏判。片段长度保持 12 字词边界，防伪全靠上面两道防线。
export function orderEditDistance(evN, libN, piecesIn, anchorFrag) {
  if (!evN || !libN) return { dist: 1, seq: [], found: 0, pieces: 0 };
  if (libN.includes(evN)) return { dist: 0, seq: [0], found: 1, pieces: 1 };
  // 锚定窗口：以最长命中片段为中心，前留 0.4L、后留 1.8L，够覆盖插入的脚注/邻栏
  const at = anchorFrag ? libN.indexOf(anchorFrag) : -1;
  const L = evN.length;
  const win = at >= 0
    ? libN.slice(Math.max(0, at - Math.ceil(L * 0.4)), at + Math.ceil(L * 1.8))
    : libN;
  const seqU = [];
  let total = 0;
  const cand = (piecesIn && piecesIn.length) ? piecesIn : null;
  if (cand) {
    for (const p of cand) {
      if (!p || p.length < 6) continue;
      total++;
      const a = win.indexOf(p);
      if (a < 0) continue;
      if (win.indexOf(p, a + 1) >= 0) continue;   // 窗口内重复 → 歧义，弃用
      seqU.push(a);
    }
  } else {
    for (let i = 0; i + ORDER_MIN_LEN <= evN.length; i += ORDER_MIN_LEN) {
      const p = evN.slice(i, i + ORDER_MIN_LEN);
      total++;
      const a = win.indexOf(p);
      if (a < 0) continue;
      if (win.indexOf(p, a + 1) >= 0) continue;
      seqU.push(a);
    }
  }
  if (total === 0) return { dist: 0, seq: [], found: 0, pieces: 0 };
  // 一个片段都定位不到 → 「未知」，记 1 而非 0。
  // 绝不能返回 0：那是「顺序正常」的假安全感。是否可信由 orderReliable 判定，
  // 判读层在 orderReliable=false 时不会据此断言顺序错乱。
  if (seqU.length === 0) return { dist: 1, seq: [], found: 0, pieces: total };
  if (seqU.length === 1) return { dist: 0, seq: seqU, found: 1, pieces: total };
  let invU = 0, pairsU = 0;
  for (let i = 0; i < seqU.length; i++) {
    for (let j = i + 1; j < seqU.length; j++) { pairsU++; if (seqU[i] > seqU[j]) invU++; }
  }
  return { dist: pairsU ? invU / pairsU : 0, seq: seqU, found: seqU.length, pieces: total };
}

// ---------- 4. 表格结构相似度（TEDS 简化版）----------
// OmniDocBench 用 PubTabNet 的树编辑距离 TEDS。此处做轻量版：
// 抽出行列骨架（HTML 表格数 tr/td，或文本表格的分隔行数与列数），比对结构 + 单元格内容。
// 只在依据含表格特征时启用，纯文本题返回 null（不参与判读）。
export function tableStructure(rawEv, rawLib) {
  const cellsOf = (s) => {
    const t = String(s || '');
    if (/<table[\s>]/i.test(t)) {
      const rows = t.match(/<tr[\s\S]*?<\/tr>/gi) || [];
      return rows.map((r) => (r.match(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi) || [])
        .map((c) => normText(c.replace(/<[^>]+>/g, ''))));
    }
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return null;
    const rows = lines.map((l) => l.split(/\t|\||；|;/).map((c) => normText(c)).filter(Boolean));
    return rows.some((r) => r.length >= 2) ? rows : null;
  };
  const a = cellsOf(rawEv), b = cellsOf(rawLib);
  if (!a || !b) return null;
  const flatA = a.flat().filter(Boolean), flatB = new Set(b.flat().filter(Boolean));
  if (!flatA.length) return null;
  const hit = flatA.filter((c) => flatB.has(c)).length;
  const cellSim = hit / flatA.length;
  // 结构相似度：行数与最大列数的接近程度
  const colsOf = (rs) => Math.max(...rs.map((r) => r.length), 0);
  const rowSim = 1 - Math.min(1, Math.abs(a.length - b.length) / Math.max(a.length, b.length));
  const colSim = 1 - Math.min(1, Math.abs(colsOf(a) - colsOf(b)) / Math.max(colsOf(a), colsOf(b), 1));
  return { score: cellSim * 0.6 + rowSim * 0.2 + colSim * 0.2, cellSim, rowSim, colSim, cells: flatA.length, hitCells: hit };
}

// ---------- 最长连续命中（保留：用于定位锚点与「单切片是否装得下」）----------
export function longestHit(evN, libN) {
  if (!evN || !libN) return { len: 0, frag: '' };
  if (libN.includes(evN)) return { len: evN.length, frag: evN };
  let lo = 0, hi = Math.min(evN.length, 200), best = 0, bestAt = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (mid === 0) { lo = 1; continue; }
    let found = -1;
    for (let i = 0; i + mid <= evN.length; i += 4) {
      if (libN.includes(evN.slice(i, i + mid))) { found = i; break; }
    }
    if (found >= 0) { best = mid; bestAt = found; lo = mid + 1; } else hi = mid - 1;
  }
  for (let i = Math.max(0, bestAt - 4); i < Math.min(bestAt + 4, evN.length - best + 1); i++) {
    if (libN.includes(evN.slice(i, i + best + 1))) { best += 1; bestAt = i; }
  }
  return { len: best, frag: evN.slice(bestAt, bestAt + best) };
}

// ---------- 多句 evidence 拆分 ----------
// 🔴 推理题的 evidence 常是【两句独立引文用「；」拼接】（出题时要求逐句照抄原文，
// 推理需要两处证据）。原文里这两句本来就可能是「后一句在前」，
// 把整条 evidence 当一段连续原文去要求顺序，必然算出高逆序 —— 又是一桩冤案。
// 实测 R-005：两句在库里顺序与 evidence 相反，但各自内部完全有序，
// 旧口径判 50% 逆序「阅读顺序错乱」，实际解析器无罪。
// 故：含分隔符且拆出的每段都够长时，顺序指标【按句分别算、取最差】。
export function splitEvidence(rawEv) {
  const parts = String(rawEv || '').split(/[；;]\s*|\n+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  // 每段至少 20 个归一化字符才算「独立引文」，否则可能只是表格分隔符
  if (!parts.every((p) => normText(p).length >= 20)) return null;
  return parts;
}

// 🔴 摘写型引文（含「...」「…」省略号）不能要求连续有序。
// 省略号本身就宣告「这里跳过了内容」，拼起来的片段在原文里当然可能倒着出现。
// 实测 40 题卷 R-002：evidence = "we predicted GPT-4's final loss ... by fitting a
// scaling law ... from models trained using..."，原文里 "from models trained..." 在前、
// "scaling law predicted ... final loss" 在后，算出 38% 逆序 —— 又冤枉了解析器。
// 故含省略号时顺序指标置为「不适用」（found=0 → orderReliable=false，判读层不据此定罪）。
export function isExcerpted(rawEv) {
  return /\.{3}|…|·{3}/.test(String(rawEv || ''));
}

// ---------- 四指标汇总 ----------
export function parseMetrics(rawEv, rawLib) {
  const evN = normText(rawEv), libN = normText(rawLib);
  const hit = longestHit(evN, libN);
  const cov = textCoverage(rawEv, rawLib);            // 原始文本：通道A 要靠空格切词
  // 顺序：多句拼接的 evidence 按句分别判，取最差的一句（句内顺序才是解析器的责任）
  // 摘写型（含省略号）的句跳过顺序判定 —— 省略号已宣告跳过内容，顺序无保证。
  const sents = splitEvidence(rawEv);
  let ord;
  if (isExcerpted(rawEv) && !sents) {
    ord = { dist: 1, seq: [], found: 0, pieces: 0, excerpted: true };
  } else if (sents) {
    const each = sents.map((s) => {
      if (isExcerpted(s)) return { dist: 1, seq: [], found: 0, pieces: 0, excerpted: true };
      const sn = normText(s);
      const sh = longestHit(sn, libN);
      return orderEditDistance(sn, libN, orderPieces(s), sh.frag);
    });
    const worst = each.reduce((a, b) => (b.dist > a.dist ? b : a), each[0]);
    ord = {
      dist: worst.dist, seq: worst.seq,
      found: each.reduce((n, e) => n + e.found, 0),
      pieces: each.reduce((n, e) => n + e.pieces, 0),
      perSentence: each.map((e) => e.dist),
    };
  } else {
    ord = orderEditDistance(evN, libN, orderPieces(rawEv), hit.frag);
  }
  const ted = looksLikeTable(rawEv) ? tableStructure(rawEv, rawLib) : null;
  return {
    evLen: evN.length,
    hitLen: hit.len, frag: hit.frag,
    coverage: cov.rate, missUnits: cov.miss,
    textEdit: textEditDistance(evN, libN, hit.frag),
    orderEdit: ord.dist, orderFound: ord.found, orderPieces: ord.pieces,
    // 顺序指标可靠度：命中片段太少时，逆序比例是「样本不足的 0」，不是「真的有序」。
    // R-010 实测：片段大多被版面劈开而匹配不上，剩下的恰好递增 → dist=0，
    // 若直接采信会给出假的安全感。故单列此值，判读时要求 ≥3 个命中片段。
    orderReliable: ord.pieces > 0 && ord.found >= 3 && ord.found / ord.pieces >= 0.5,
    orderPerSentence: ord.perSentence || null,   // 多句 evidence 时各句的逆序比例
    orderExcerpted: !!ord.excerpted,             // 摘写型引文：顺序不适用
    tableTeds: ted ? ted.score : null, tableDetail: ted,
    exact: evN.length > 0 && libN.includes(evN),
  };
}

// ---------- 判读：字在不在 × 顺序对不对 ----------
// 阈值均为工程判断，依据实测冤案标定（见 test_parse_metrics.mjs）。
export const TH = {
  covHigh: 0.92,   // 字基本都在
  covMid: 0.60,    // 一半以上在
  orderBad: 0.15,  // 逆序比例超过此值算乱序
  editMinor: 0.08, // 编辑距离小于此值算零碎差异
};

// 返回 { kind, reason }：kind 用于上层映射到具体 verdict
//   exact        完整命中
//   order_broken 字都在，且【有足够证据】证明顺序被打乱（双栏交错）
//   inserted     字都在，顺序证据不足，但编辑距离大 → 中间被插了东西（脚注/邻栏）
//   minor        零碎差异（符号/连字符）
//   loss         真丢字
//   absent       依据根本不在（考卷抄错 / 挂错文档 / 图表公式读不出）
//
// order_broken 与 inserted 分开，是为了不撒谎：前者敢断言「顺序错乱」，
// 后者只敢断言「字没丢、中间有插入」，不把样本不足的 0 当成「顺序正常」。
// 两者都属解析侧问题，都不该记到考卷头上。
export function classify(m) {
  const pct = (x) => `${(x * 100).toFixed(0)}%`;
  if (m.exact) return { kind: 'exact', reason: '依据逐字完整命中' };
  if (m.coverage >= TH.covHigh) {
    if (m.orderReliable && m.orderEdit >= TH.orderBad) {
      return { kind: 'order_broken', reason: `字覆盖 ${pct(m.coverage)}，阅读顺序逆序 ${pct(m.orderEdit)}（${m.orderFound}/${m.orderPieces} 片段可定位）——字没丢，是版面顺序被打乱` };
    }
    if (m.textEdit <= TH.editMinor) return { kind: 'minor', reason: '仅零碎符号差异' };
    const orderNote = m.orderReliable
      ? `顺序基本正常（${m.orderFound}/${m.orderPieces} 片段可定位，逆序 ${pct(m.orderEdit)}）`
      : `顺序仅 ${m.orderFound}/${m.orderPieces} 片段可定位，样本不足、不判定乱序`;
    return {
      kind: 'inserted',
      reason: `字覆盖 ${pct(m.coverage)}，字基本没丢；编辑距离 ${m.textEdit.toFixed(2)} 说明中间被插入内容（脚注/邻栏）；${orderNote}`,
    };
  }
  if (m.coverage >= TH.covMid) return { kind: 'loss', reason: `字覆盖仅 ${pct(m.coverage)}，确有缺字` };
  return { kind: 'absent', reason: `字覆盖仅 ${pct(m.coverage)}，依据基本不在该文本中` };
}
