// 评测引擎：只调用真实问答链路（api.streamChat → 薄代理 → RAGFlow），
// 不修改任何检索/生成参数 —— 测试集是封存考卷，跑分只做"考试+阅卷"，不做针对性调优。
//
// 阅卷规则（启发式，透明可审计）：
// 1) 引用命中：reference 中任一 document_name 匹配 target_doc（宽松包含匹配）
// 2) 答案正确：expected_answer / evidence 的关键片段在回答中出现
//    - 数字（含千分位/小数）必须全部出现（长数字允许去逗号后匹配）
//    - 中文关键词按 2~6 字滑窗提取核心词，覆盖率 ≥ 0.6 判对
//    - 判定过程逐题输出 matched/missed，可人工复核
import * as api from './api.js';

export async function loadTestset(catName) {
  const res = await fetch(`/testsets/${catName}.json`);
  if (!res.ok) throw new Error(`测试集加载失败：${catName}（HTTP ${res.status}）`);
  const data = await res.json();
  if (!Array.isArray(data) || !data.length) throw new Error(`测试集为空：${catName}`);
  return data;
}

// ---- 阅卷 ----
const norm = (s) => String(s || '')
  .replace(/[，。？！；：、（）()\[\]【】"'"'\s]/g, '')
  .replace(/,/g, '')
  .toLowerCase();

export function extractNumbers(text) {
  const raw = String(text || '').match(/\d[\d,]*(?:\.\d+)?/g) || [];
  return [...new Set(raw.map((n) => n.replace(/,/g, '')).filter((n) => n.replace(/\./g, '').length >= 2))];
}

// 中文核心词：按标点切子句后取 4 字滑窗片段。
// 不再把整句当一个"关键词"（旧版把"从5元降到05元"去数字后整段比对，措辞稍变即 0% 覆盖，属误判）。
const STOP = ['不得', '应当', '可以', '或者', '以及', '并且', '按照', '根据', '规定', '人民', '单位', '进行', '相关', '以上', '以下', '不满', '超过', '低于', '高于', '同时', '其中', '此外', '深入', '协同'];
export function extractKeywords(text) {
  // 标点/数字/字母都作为切分边界，只留纯中文子句
  const segs = String(text || '').split(/[^\u4e00-\u9fff]+/).filter((s) => s.length >= 2);
  const kws = new Set();
  for (const seg of segs) {
    if (seg.length <= 4) { if (!STOP.includes(seg)) kws.add(seg); }
    else {
      for (let i = 0; i + 4 <= seg.length; i += 2) {
        const w = seg.slice(i, i + 4);
        if (!STOP.includes(w)) kws.add(w);
      }
      // 收尾片段，避免句尾词漏采
      const tail = seg.slice(-4);
      if (!STOP.includes(tail)) kws.add(tail);
    }
  }
  return [...kws];
}

// 单关键词命中：整词包含，或只允许 1 个字符差异（替换/缺失/多出），
// 如"元降到"vs"元降至"。不做无约束的子序列匹配（会放进乱序巧合）。
function kwHit(kw, ansN) {
  const k = norm(kw);
  if (!k) return true;
  if (ansN.includes(k)) return true;
  if (k.length < 2) return false;
  // 在回答中找与 k 编辑距离 ≤1 的窗口
  for (let i = 0; i < ansN.length; i++) {
    if (ansN[i] !== k[0] && ansN[i] !== k[1]) continue; // 快速跳过
    for (const w of [k.length - 1, k.length, k.length + 1]) {
      if (w < 1 || i + w > ansN.length) continue;
      if (editDistLE1(k, ansN.slice(i, i + w))) return true;
    }
  }
  return false;
}
function editDistLE1(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (la > lb) i++;
    else if (lb > la) j++;
    else { i++; j++; }
  }
  return edits + (la - i) + (lb - j) <= 1;
}

// 中文数字 ↔ 阿拉伯数字（覆盖 一~九十九、百分之X），解决"百分之八十 vs 80%"类等价表述
const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
export function cn2num(s) {
  const str = String(s || '');
  if (/^\d+(\.\d+)?$/.test(str)) return Number(str);
  if (!/^[零一二两三四五六七八九十百]+$/.test(str)) return null;
  if (str === '十') return 10;
  const ti = str.indexOf('十');
  if (ti >= 0) {
    const tens = ti === 0 ? 1 : (CN_DIGIT[str[ti - 1]] ?? null);
    const ones = ti === str.length - 1 ? 0 : (CN_DIGIT[str[ti + 1]] ?? null);
    if (tens == null || ones == null) return null;
    return tens * 10 + ones;
  }
  if (str.length === 1) return CN_DIGIT[str] ?? null;
  return null;
}
// 把文本里的中文数字表达统一成阿拉伯形式（仅用于比对，不改原文）
export function normalizeCnNumbers(text) {
  return String(text || '')
    .replace(/百分之([零一二两三四五六七八九十百]+|\d+(?:\.\d+)?)/g, (_, n) => {
      const v = cn2num(n); return v == null ? `百分之${n}` : `${v}%`;
    })
    .replace(/([零一二两三四五六七八九十])(?=个|天|日|月|年|倍|次|条|份|元|万|亿|周|小时|分钟|人|名|项|页|种|档)/g, (_, n) => {
      const v = cn2num(n); return v == null ? n : String(v);
    })
    .replace(/十(?=个|天|日|月|年|倍|次|条|份|元|万|亿|周|小时|分钟|人|名|项|页|种|档)/g, '10');
}

export function gradeOne(item, answer, refs) {
  // 比对前统一中文数字（"百分之八十"→"80%"、"三十日"→"30日"），期望与回答两侧同等处理
  const ansN = norm(normalizeCnNumbers(answer));
  const expectedN = norm(normalizeCnNumbers(item.expected_answer));
  const notFound = /not found in the dataset/i.test(answer) || !answer.trim();

  // 引用命中
  const targets = (item.target_doc_ids?.length ? item.target_doc_ids : [item.target_doc]).filter(Boolean).map(norm);
  const refDocs = (Array.isArray(refs) ? refs : []).map((r) => norm(r.document_name || r.document_keyword));
  const citeHit = targets.some((t) => refDocs.some((d) => d && (d.includes(t) || t.includes(d))));

  // 数字核对：只核对期望答案里的显著数字（evidence 常含多个无关数字，不参与判分）。
  // 允许等价表述：精确值 / 去掉小数尾零 / 亿元换算（±0.5% 容差，覆盖"约1688.38亿元"写法）。
  const expectNums = extractNumbers(normalizeCnNumbers(item.expected_answer));
  const ansNums = extractNumbers(normalizeCnNumbers(answer)).map(Number).filter((n) => Number.isFinite(n));
  const numHit = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return ansN.includes(norm(n));
    return ansNums.some((a) =>
      a === v
      || Math.abs(a - v) <= Math.max(Math.abs(v), 1) * 0.005          // 同值容差
      || Math.abs(a * 1e8 - v) <= Math.abs(v) * 0.005                 // 亿元 → 元
      || Math.abs(a - v * 1e8) <= Math.abs(v) * 1e8 * 0.005           // 元 → 亿元（极少）
      || Math.abs(a * 1e4 - v) <= Math.abs(v) * 0.005);               // 万元 → 元
  };
  const numMissed = expectNums.filter((n) => !numHit(n));

  // 关键词覆盖（模糊命中：整词或编辑距离≤1）
  const kws = extractKeywords(normalizeCnNumbers(item.expected_answer));
  const kwMatched = kws.filter((k) => kwHit(k, ansN));
  const kwMissed = kws.filter((k) => !kwHit(k, ansN));
  const coverage = kws.length ? kwMatched.length / kws.length : (notFound ? 0 : 1);

  // 证据兜底：期望答案常带"同时/已/协同工作"等修饰语，模型换个说法就被滑窗词误杀。
  // evidence 是知识库原文，若回答对原文关键词覆盖 ≥60%，视为同义改写，不判错。
  let evCoverage = null;
  if (item.evidence) {
    const evKws = extractKeywords(normalizeCnNumbers(item.evidence));
    if (evKws.length) evCoverage = evKws.filter((k) => kwHit(k, ansN)).length / evKws.length;
  }

  // 短答案兜底：期望答案很短（如"从5元降到0.5元"）时核心内容就是数字，
  // 数字全中 + 覆盖率 ≥40% 即判对，避免连接词措辞差异误杀
  const shortExpected = expectedN.length <= 12;
  const threshold = shortExpected ? 0.4 : 0.6;
  const kwOk = coverage >= threshold || (evCoverage != null && evCoverage >= 0.6);
  const correct = !notFound && numMissed.length === 0 && kwOk;
  return {
    correct, citeHit, coverage: Math.round(coverage * 100) / 100,
    evCoverage: evCoverage == null ? null : Math.round(evCoverage * 100) / 100,
    numMissed, kwMissed: kwMissed.slice(0, 6), notFound,
  };
}

// ---- 跑分 ----
// onProgress({ index, total, item, answer, refs, grade, ms, error })
// shouldYield(): 返回 true 表示用户正在智能问答等回答，跑分让路（题间等待，不打断已发出的题）
// enh: 开启增强问答时传 { datasetIds, rewrite, window, rerankId, topN }，
//      走代理 /rag/answer（增强检索 → 生成），否则走原生会话 streamChat（基线）。
export async function runEval({ chatId, items, onProgress, signal, gapMs = 800, shouldYield, enh, useCache = false }) {
  const results = [];
  const yieldWait = async () => {
    // 每 2s 检查一次；用户问答结束立即继续；停止信号可随时中断
    while (shouldYield?.() && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, 2000));
    }
  };
  for (let i = 0; i < items.length; i++) {
    if (signal?.aborted) break;
    await yieldWait(); // 开新题前让路：保证用户提问时最多只有 1 道跑分题在途
    if (signal?.aborted) break;
    const item = items[i];
    const t0 = Date.now();
    let answer = '';
    let refs = [];
    let error = null;
    let enhMeta = null; // 2026-12-09 修：声明必须在 try 外——原先在 try 内 let，rec 引用时 TDZ/作用域外抛 "enhMeta is not defined"
    // 偶发快速失败（并发会话/瞬时网络）自动重试 1 次，间隔 3s；用户主动停止不重试
    for (let attempt = 0; attempt < 2; attempt++) {
      answer = ''; refs = []; error = null; enhMeta = null;
      const tA = Date.now();
      try {
        const onEv = (ev) => {
          // 增强链路 delta 是累计全文（cumulative），原生链路是增量
          if (ev.delta) answer = ev.cumulative ? ev.delta : answer + ev.delta;
          if (ev.finalContent != null) answer = ev.finalContent;
          if (ev.reference) refs = ev.reference;
          if (ev.enh) enhMeta = ev.enh;
        };
        if (enh?.datasetIds?.length) {
          await api.streamAnswer({
            question: item.question, dataset_ids: enh.datasetIds,
            rewrite: !!enh.rewrite, window: enh.window || 0,
            top_n: enh.topN || 12, similarity_threshold: enh.threshold ?? 0,
            vector_similarity_weight: enh.vecWeight ?? 0.3,
            ...(enh.rerankId ? { rerank_id: enh.rerankId } : {}),
            eval: true, // 跑分=评测活动（2026-12-09 用户拍板）：成本账归 eval，管理员视角不计
            use_cache: !!useCache, // 缓存开关（默认关＝每题真跑）
          }, onEv, signal);
        } else {
          await api.streamChat(chatId, item.question, onEv, signal, 200000, [], true, !!useCache);
        }
      } catch (e) {
        if (signal?.aborted) break;
        error = e.message;
      }
      if (signal?.aborted) break;
      const fastEmpty = !error && !answer.trim() && Date.now() - tA < 5000;
      if (!error && !fastEmpty) break;             // 正常拿到回答
      if (attempt === 0) await new Promise((r) => setTimeout(r, 3000));
    }
    if (signal?.aborted) break;
    const grade = error
      ? { correct: false, citeHit: false, coverage: 0, numMissed: [], kwMissed: [], notFound: false }
      : gradeOne(item, answer, refs);
    const rec = { item, answer, refsCount: refs.length, grade, ms: Date.now() - t0, error, enhMeta };
    results.push(rec);
    onProgress?.({ index: i, total: items.length, ...rec });
    if (gapMs && i < items.length - 1 && !signal?.aborted) await new Promise((r) => setTimeout(r, gapMs));
    await yieldWait(); // 题间也让路
  }
  const done = results.length;
  const correct = results.filter((r) => r.grade.correct).length;
  const cited = results.filter((r) => r.grade.citeHit).length;
  return {
    results, done,
    acc: done ? correct / done : 0,
    cite: done ? cited / done : 0,
    aborted: !!signal?.aborted && done < items.length,
  };
}
