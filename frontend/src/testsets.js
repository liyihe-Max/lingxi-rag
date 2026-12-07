// 自定义考卷存储：内置封存考卷（public/testsets/*.json）+ 用户考卷（localStorage）。
//
// 三种来源：
//   builtin  —— 随仓库发布的 5 份人工封存卷，只读，不可删
//   upload   —— 用户直接上传的 JSON 考卷
//   generated—— 由测试文档经 chat 模型自动出题生成
//
// 考卷与知识库靠「库名」关联；库被删除后考卷仍保留，但跑分时会提示库不存在。

const LS_KEY = 'lingxi_custom_testsets_v1';

export const BUILTIN_CATS = ['产品技术', '企业规章制度', '客服FAQ问答库', '法律法规', '经营分析数据库'];

// 三类题型元数据（P0-2 考卷升级）。旧卷 type 为 generated_fact/custom_fact 或空 → 归为事实类。
export const QTYPES = {
  fact:       { label: '事实类',     short: '事实', badge: 'badge-blue',  desc: '答案能在原文一句话里直接找到' },
  paraphrase: { label: '同义改写类', short: '改写', badge: 'badge-amber', desc: '问题刻意换说法/口语化，考检索鲁棒性' },
  reasoning:  { label: '单文档推理类', short: '推理', badge: 'badge-green', desc: '需综合同一文档多处信息才能答出' },
};
// 考卷名里的出题时间戳（2026-12-03 用户要求：同一天出多份卷要能区分）：2026/12/3 13:42
export const tsName = (d = new Date()) =>
  `${d.toLocaleDateString('zh-CN')} ${d.toTimeString().slice(0, 5)}`;

// 一次性补名（2026-12-03）：时间戳功能上线前保存的自动出卷只有日期没有时分，
// 用考卷自身的 createdAt（保存时刻≈出题完成时刻）把 HH:MM 补回卷名末尾。
// 只动 source=generated、名字以「…YYYY/M/D」结尾且无时分的卷；上传/内置卷不碰。幂等。
export function backfillTsNames() {
  const list = loadCustomTestsets();
  let changed = false;
  const next = list.map((c) => {
    if (c.source !== 'generated' || !c.createdAt) return c;
    const m = /^(.*\d{4}\/\d{1,2}\/\d{1,2})$/.exec(String(c.name || '').trim());
    if (!m) return c;
    changed = true;
    const d = new Date(c.createdAt);
    return { ...c, name: `${m[1]} ${d.toTimeString().slice(0, 5)}` };
  });
  if (changed) persist(next);
  return changed;
}

export const qtypeOf = (item) => {
  const t = String(item?.type || '');
  return QTYPES[t] ? t : 'fact';
};
// 考卷的题型构成统计：{ fact: n, paraphrase: n, reasoning: n }
export const qtypeStats = (items) => {
  const s = { fact: 0, paraphrase: 0, reasoning: 0 };
  (items || []).forEach((it) => { s[qtypeOf(it)] += 1; });
  return s;
};

export function loadCustomTestsets() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function persist(list) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(list));
    import('./sync.js').then(({ pushUserData }) => import('./api.js').then((api) => pushUserData(LS_KEY, api.getSavedUser()?.id)));
    return true;
  } catch (e) {
    // 考卷体积可能较大，超配额时明确报错而不是静默丢弃
    throw new Error(`考卷保存失败（浏览器存储可能已满）：${e.message}`);
  }
}

export function saveCustomTestset(entry) {
  const list = loadCustomTestsets();
  const item = {
    id: entry.id || `ts_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: entry.name,
    cat: entry.cat || '',
    source: entry.source || 'upload',
    items: entry.items,
    createdAt: entry.createdAt || Date.now(),
  };
  // 上传文档出卷（2026-12-03）：不绑知识库，跑分时再挑库（文档入哪个库就用哪个库跑）
  if (entry.unbound) item.unbound = true;
  const next = [item, ...list.filter((x) => x.id !== item.id)];
  persist(next);
  return item;
}

export function deleteCustomTestset(id) {
  persist(loadCustomTestsets().filter((x) => x.id !== id));
}

// 校验并规范化考卷数组。返回 { ok, items, error }
// 只要求 question + expected_answer；target_doc / evidence 缺失时降级但不拒收。
export function normalizeTestset(arr, fallbackCat = '') {
  if (!Array.isArray(arr)) return { ok: false, error: '考卷必须是 JSON 数组' };
  if (!arr.length) return { ok: false, error: '考卷为空' };
  const items = [];
  const skipped = [];
  arr.forEach((it, i) => {
    if (!it || typeof it !== 'object') { skipped.push(i + 1); return; }
    const q = String(it.question || '').trim();
    const a = String(it.expected_answer ?? it.answer ?? '').trim();
    if (!q || !a) { skipped.push(i + 1); return; }
    const td = String(it.target_doc || '').trim();
    const row = {
      id: String(it.id || `Q-${String(items.length + 1).padStart(3, '0')}`),
      question: q,
      expected_answer: a,
      target_doc: td,
      target_doc_ids: Array.isArray(it.target_doc_ids) && it.target_doc_ids.length
        ? it.target_doc_ids : (td ? [td] : []),
      evidence: String(it.evidence || '').trim(),
      category: String(it.category || fallbackCat || ''),
      type: String(it.type || 'custom_fact'),
    };
    // 出卷质检/双盲复核结果随卷保存（2026-12-02）：考卷可信度可追溯。
    // review.status: pass=另一模型遮答案重答一致 / error=未能复核（人工抽查）
    if (typeof it.evidence_verified === 'boolean') {
      row.evidence_verified = it.evidence_verified;
      row.evidence_hit_ratio = it.evidence_hit_ratio ?? null;
    }
    if (it.review && typeof it.review === 'object') {
      row.review = { status: String(it.review.status || ''), reason: it.review.reason || undefined };
    }
    // 同义改写题的「改写前」直白问法（2026-12-04）：question 为改写后问法，随卷保留供预览对比
    if (it.original_question) {
      const oq = String(it.original_question).trim();
      if (oq) row.original_question = oq;
    }
    // P1-7 真实错题溯源：踩的原因/补充/当时的坏回答，随卷保存供 badcase 归因
    if (it.badcase && typeof it.badcase === 'object') {
      row.badcase = {
        reason: String(it.badcase.reason || ''),
        note: String(it.badcase.note || ''),
        badAnswer: String(it.badcase.badAnswer || ''),
        at: it.badcase.at || null,
      };
    }
    items.push(row);
  });
  if (!items.length) return { ok: false, error: '没有一道题包含 question 与 expected_answer' };
  return { ok: true, items, skipped };
}

// 统一读取：内置走 fetch，自定义走内存
export async function resolveTestset(task) {
  if (task.testsetItems?.length) return task.testsetItems;
  if (task.testsetId) {
    const found = loadCustomTestsets().find((x) => x.id === task.testsetId);
    if (found?.items?.length) return found.items;
    throw new Error('考卷已被删除，无法执行');
  }
  const res = await fetch(`/testsets/${task.cat}.json`);
  if (!res.ok) throw new Error(`测试集加载失败：${task.cat}（HTTP ${res.status}）`);
  const data = await res.json();
  if (!Array.isArray(data) || !data.length) throw new Error(`测试集为空：${task.cat}`);
  return data;
}
