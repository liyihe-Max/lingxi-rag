// 真实后端常量与纯工具函数（无任何模拟数据）。
// 唯一入口：后端薄代理（backend/app.py），路径与 RAGFlow 官方 API 一致，鉴权由代理在服务端注入。
// 同源相对路径：由 Vite dev server 把 /api 与 /rag 代理到本机薄代理 127.0.0.1:8400。
export const API_BASE = '';

// 库名 → 图标/配色：按名称关键词自动匹配（无对照表，任何新建库都能自动获得图案）。
// 规则从上到下，命中即止；都不中给默认 📚。库名就是用户起的名字，直接展示。
const ICON_RULES = [
  { re: /法律|法规|法条|合同|劳动法|诉讼|司法/, icon: '⚖️', tint: ['#fef2f2', '#dc2626'] },
  { re: /财报|经营|财务|营收|年报|分析数据|报表|会计|审计/, icon: '📊', tint: ['#ecfeff', '#0891b2'] },
  { re: /客服|FAQ|问答|faq|售后|工单/i, icon: '💬', tint: ['#f0fdf4', '#16a34a'] },
  { re: /规章|制度|考勤|员工|人事|行政|手册|规范/, icon: '🏢', tint: ['#eff6ff', '#2563eb'] },
  { re: /产品|技术|研发|部署|架构|API|开发|代码|运维/i, icon: '🖥️', tint: ['#fff7ed', '#ea580c'] },
  { re: /银行|金融|贷款|存款|理财|保险|证券|基金/, icon: '🏦', tint: ['#fefce8', '#ca8a04'] },
  { re: /医疗|健康|药|病|诊|医院/, icon: '🏥', tint: ['#fdf2f8', '#db2777'] },
  { re: /教育|培训|课程|学习|教学|考试/, icon: '🎓', tint: ['#f5f3ff', '#7c3aed'] },
  { re: /营销|市场|销售|客户|推广|运营/, icon: '📣', tint: ['#fff7ed', '#f97316'] },
  { re: /安全|风控|合规|保密/, icon: '🛡️', tint: ['#f0f9ff', '#0284c7'] },
  { re: /物流|仓储|供应链|运输|配送/, icon: '🚚', tint: ['#f7fee7', '#65a30d'] },
  { re: /新闻|资讯|公告|通知|文档|资料/, icon: '📰', tint: ['#f8fafc', '#475569'] },
];
export const catInfo = (name) => {
  const s = String(name || '');
  for (const r of ICON_RULES) if (r.re.test(s)) return { icon: r.icon, tint: r.tint, matched: true };
  return { icon: '📚', tint: ['#f8fafc', '#64748b'], matched: false };
};
// 库名即显示名（历史遗留：不再做任何翻译）
export const displayName = (name) => String(name || '');

export const CHUNKER_KEY = 'GeneralChunker:SixApplesFall';
export const EMBEDDING_MODEL = 'bge-m3:latest@localollama@Ollama';
export const LLM_ID = 'deepseek-ai/DeepSeek-V3.1@sf-baseline@SILICONFLOW';
export const RERANK_ID = 'bge-reranker-v2-m3@localrerank@Xinference';

// 参数调优最终结论（实测依据），默认值照抄
export const CHAT_DEFAULTS = { top_n: 20, similarity_threshold: 0, keywords_similarity_weight: 0.7 };

export const shortModel = (name) => String(name || '').split('@')[0];
export const isLocalModel = (name) => /@localollama@|@localrerank@/i.test(String(name || ''));

export const chunkerConfig = (ds) => ds?.parser_config?.[CHUNKER_KEY] || {};

export const buildParserConfig = (chunkTokenSize, overlappedPercent) => ({
  [CHUNKER_KEY]: { chunk_token_size: chunkTokenSize, overlapped_percent: overlappedPercent },
});

// 文档状态映射（照实测规则，不自行发明）
export function docStatus(doc) {
  const s = String(doc?.ingestion_status || '').toUpperCase();
  const p = Number(doc?.progress ?? 0);
  if (s === 'FAILED' || s === 'FAIL' || p < 0) return 'failed';
  if (s === 'SCHEDULED') return 'queued';
  if (s === 'RUNNING' || (p > 0 && p < 1)) return 'parsing';
  if (s === 'COMPLETED' || p === 1 || doc?.status === '1') return 'done';
  return 'pending'; // UNSTART 或 progress === 0
}

export const isActiveDoc = (doc) => ['queued', 'parsing'].includes(docStatus(doc));

let uidCounter = 1000;
export const uid = (p = 'id') => `${p}_${Date.now().toString(36)}_${(uidCounter++).toString(36)}`;

export const fmtSize = (bytes) => {
  const n = Number(bytes) || 0;
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
};

// 后端 create_date 已是 "YYYY-MM-DD HH:mm:ss" 字符串，直接截断展示
export const fmtDateStr = (s) => (s ? String(s).slice(0, 16) : '—');

export const fmtTs = (ts) => {
  if (!ts) return '—';
  const d = new Date(typeof ts === 'number' && ts < 1e12 ? ts * 1000 : ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// 引用下标解析：[ID:n] 0 起优先，越界回退 1 起；都取不到返回 null（渲染纯文本 [n]）
export function resolveRef(refs, n) {
  if (!Array.isArray(refs)) return null;
  if (n >= 0 && n < refs.length) return refs[n];
  if (n - 1 >= 0 && n - 1 < refs.length) return refs[n - 1];
  return null;
}

export const refPage = (ref) => (Array.isArray(ref?.positions) && Array.isArray(ref.positions[0]) ? ref.positions[0][0] : null);

// 评测页只读展示的实测跑分（静态事实，非模拟运行）
export const BENCHMARK_RUNS = [
  { id: 'b1', name: '银行库 · 128 切片 · 全云端', acc: 0.86, cite: 0.98, note: '云端 embedding + 云端 rerank 基线' },
  { id: 'b2', name: '银行库 · 128 切片 · 本地检索', acc: 0.92, cite: 0.98, note: '本地 Ollama embedding + 本地 rerank，当前最优', best: true },
  { id: 'b3', name: '银行库 · 512 切片', acc: 0.68, cite: null, note: '大切片稀释检索精度，正确率显著下降' },
  { id: 'b4', name: '银行库 · 128 + 25% 重叠', acc: 0.78, cite: 1.0, note: '重复切片挤占检索席位，正确率反而降低' },
];
