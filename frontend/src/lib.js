// 真实后端常量与纯工具函数（无任何模拟数据）。
// 唯一入口：后端薄代理（公网 HTTPS 隧道映射），路径与 RAGFlow 官方 API 一致，鉴权由代理在服务端注入。
// 预览运行在 WebContainer 公网域名中，127.0.0.1 指向容器自身而非后端，必须走公网地址。

// 磁盘运行：走同源相对路径，由 Vite dev server 代理到本机薄代理 127.0.0.1:8400。
// （原 WebContainer 版本需公网隧道，因容器内 127.0.0.1 指向容器自身；磁盘运行无此限制。）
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
export const CHAT_DEFAULTS = { top_n: 8, similarity_threshold: 0, keywords_similarity_weight: 0.7 }; // 2026-12-11 用户拍板：问答默认 top_n=8 与评测同口径（20 的长上下文 prefill 慢且 borderline 题口径不一）

// 中文提示词：RAGFlow 默认 system 是英文（"answer in detail"），会导致回答夹英文。
// 新建会话一律带上这份中文配置（存量 6 个会话已通过 API 同步更新）。
export const ZH_PROMPT_CONFIG = {
  system:
    '你是一个专业的中文知识库问答助手。请严格依据下面的知识库内容回答问题，' +
    // 2026-12-03 用户要求：不要"依据知识库原文：…解答：…"两段式，直接给答案，引用角标内嵌
    '直接给出解答，不要单独罗列或整段摘抄原文，不要出现"依据知识库原文""解答："这类标题；' +
    '把依据自然融入答案表述（如"根据《XX法》第X条规定，…"），并在相应论述后保留 [ID:n] 引用角标。' +
    // 2026-12-07 用户拍板：角标必须在句末标点后，禁止劈词/插句中（前端 normalizeCites 兜底）
    '[ID:n] 引用角标必须紧跟在完整句子结束的标点（。！？；）之后，禁止插在词语中间或句子中间；一句话引用多个切片时，把多个角标连续放在句末标点之后。' +
    // 防编造硬约束（2026-12-03）：去掉"先抄原文"后补上，关键信息必须逐字来自切片
    '答案中的每个关键信息（数字、比例、期限、条件、结论）都必须能在所引 [ID:n] 切片原文中找到，不得凭常识或推测补充；切片里没有的信息宁可不说。' +
    '无论知识库原文是什么语言，你的回答必须全部使用简体中文（文档名、法条编号、专有名词可保留原文）。' +
    '当知识库内容与问题完全无关时，你的回答必须包含这句话："知识库中未找到相关内容"，不得编造。' +
    '回答需结合聊天历史。\n' +
    '以下是知识库内容：\n{knowledge}\n以上是知识库内容。',
  empty_response: '知识库中未找到相关内容',
  parameters: [{ key: 'knowledge', optional: false }],
  quote: true,
  refine_multiturn: true,
  tts: false,
  prologue: '您好！我是知识库助手，请问有什么可以帮您？',
};

export const shortModel = (name) => String(name || '').split('@')[0];

// 内网实例白名单：这两个实例的 base_url 指向内网（92 的 Ollama / 本机 Xinference）
const LOCAL_INSTANCES = ['localollama', 'localrerank'];

// 判断模型是否跑在内网。
// 注意 /api/v1/models 返回的 name 只有裸模型名（如 bge-m3:latest），
// 实例信息在 instance_name / provider_name 字段里，不能只看 name 里的 @ 后缀。
// 同时兼容数据集配置里的全限定写法（bge-m3:latest@localollama@Ollama）。
export const isLocalModel = (model) => {
  if (!model) return false;
  if (typeof model === 'string') {
    return LOCAL_INSTANCES.some((i) => model.toLowerCase().includes('@' + i));
  }
  const inst = String(model.instance_name || '').toLowerCase();
  if (LOCAL_INSTANCES.includes(inst)) return true;
  // 兜底：provider 是本地推理引擎且实例名不是公网基线
  const prov = String(model.provider_name || '').toLowerCase();
  return (prov === 'ollama' || prov === 'xinference') && inst !== 'sf-baseline';
};

export const chunkerConfig = (ds) => ds?.parser_config?.[CHUNKER_KEY] || {};

// 实测（2026-12-02，_probe_parser_* 探测库）：
// - general 键固定 GeneralChunker:SixApplesFall，chunk_token_size/overlapped_percent 有效；
// - laws→TitleChunker / manual→ManualChunker / paper→TitleChunker / qa→QAChunker，
//   配置键带实例随机后缀，由引擎建库时自动生成默认结构（按条款/标题正则切）；
//   实测往这些键塞 chunk_token_size 会被引擎丢弃——结构模板不吃 token 参数。
// 所以：general 显式写 chunk 参数；非 general 传空配置让引擎生成默认，别画蛇添足。
export const buildParserConfig = (chunkTokenSize, overlappedPercent, parserId = 'general') => {
  if (parserId && parserId !== 'general') return {};
  return { [CHUNKER_KEY]: { chunk_token_size: chunkTokenSize, overlapped_percent: overlappedPercent } };
};

// 该模板是否吃"切片大小/重叠"参数（结构模板不吃，UI 应禁用这两项）
export const parserUsesChunkParams = (parserId) => !parserId || parserId === 'general';

// ---------- P1-5b 解析模板（分块策略） ----------
// RAGFlow 引擎自带的按结构切分模板：建库/库设置可选，不再写死 general。
export const PARSERS = [
  { id: 'general', label: '通用（固定切片）', hint: '按固定 token 数切，适合大多数文档；当前基线 92% 用的就是它' },
  { id: 'laws', label: '法律法规（按条款）', hint: '按「第X条/章/节」结构切，条款不被拦腰切断，适合制度、合同、法规' },
  { id: 'manual', label: '手册（按标题层级）', hint: '按标题层级切，适合产品手册、技术文档、操作规范' },
  { id: 'paper', label: '论文（按章节）', hint: '按摘要/章节结构切，适合学术论文、研究报告' },
  { id: 'qa', label: 'QA（按问答对）', hint: '按一问一答切，适合 FAQ、客服问答（要求文档本身是问答格式）' },
];
export const parserLabel = (id) => PARSERS.find((p) => p.id === id)?.label || id || 'general';

// 库类别 → 默认解析模板（词表 2026-12-02 扩充：覆盖常见同义词/英文写法）
// 注意顺序：laws 最先（"产品质保条款"这类混合名优先按条款），qa 次之，manual 再次。
export function defaultParserFor(name) {
  const s = String(name || '');
  // 按条款切：法律/法规/规章/制度/合同/章程/协议/办法/条例/细则/守则/公约/政策/合规/风控/劳动/人事/考勤/薪酬/绩效/奖惩/保密/竞业/知识产权/授权/许可/诉讼/仲裁/司法/判例 + 英文
  if (/法律|法规|法条|法治|法务|合同|协议|章程|规章|制度|条例|办法|细则|守则|公约|条款|政策|合规|风控|审计|劳动法|劳动|人事|考勤|员工|薪酬|薪资|绩效|奖惩|行政|规范|保密|竞业|知识产权|授权|许可|诉讼|仲裁|司法|判例|案例法|legal|law|contract|policy|compliance|regulation/i.test(s)) return 'laws';
  // 按问答对切：客服/FAQ/问答/售后/工单/帮助中心/知识库问答/常见问题/咨询/答疑 + 英文
  if (/客服|FAQ|问答|售后|工单|帮助中心|常见问题|咨询|答疑|客诉|投诉处理|support|helpdesk|help\s*center/i.test(s)) return 'qa';
  // 按标题切：手册/指南/教程/说明书/文档/产品/技术/研发/开发/部署/架构/运维/API/SDK/操作/使用/安装/配置/白皮书/规范文档 + 英文
  if (/手册|指南|教程|说明书|使用说明|操作规范|产品|技术|研发|开发|部署|架构|运维|API|SDK|文档|白皮书|安装|配置|快速上手|入门|manual|guide|handbook|tutorial|docs|documentation|wiki/i.test(s)) return 'manual';
  // 论文章节切：论文/学报/期刊/研究报告/综述/学术/预印本 + 英文
  if (/论文|学报|期刊|研究报告|综述|学术|预印本|paper|journal|arxiv|thesis/i.test(s)) return 'paper';
  return 'general';
}

// ---------- P1-5b 1c：内容信号判定（照开源实现移植，不再猜名字） ----------
// 出处（2026-12-02 核实原文）：
// - RAGFlow v0.19.1 rag/nlp/__init__.py 的 BULLET_PATTERN（4 套编号体系）+ not_bullet
//   + bullets_category（按"命中行数"给每套体系计分取最高，全 0 返回 -1=无编号结构）；
//   qa.py 的 QUESTION_PATTERN（11 条问题编号正则）+ rmPrefix（问答前缀正则）+
//   txt/csv 两列配对（逐行 split 后恰好 2 列的行数决定能否按问答对切）。
// - langchain MarkdownHeaderTextSplitter：只认 "#"+空格 的标题行，``` 代码块内不算。
// - unstructured text_type.py / RAGFlow not_title：短行、无句末标点才算标题。
// 用法：对 /rag/doc-text 已提取的全文数一遍结构信号 → contentParserSignal(text)；
// suggestParser 的优先级：扫描版/图片警告 > 内容信号（有文本才生效）> 库名关键词兜底。
const CN_NUM = '零一二三四五六七八九十百0-9';
// RAGFlow BULLET_PATTERN 原文四套（索引 0=法条编章节条 / 1=数字编号 / 2=中文章节+中文序号 / 3=英文 PART/Chapter/Section/Article）
export const BULLET_PATTERN = [
  [
    new RegExp(`^第[${CN_NUM}]+(分?编|部分)`),
    new RegExp(`^第[${CN_NUM}]+章`),
    new RegExp(`^第[${CN_NUM}]+节`),
    new RegExp(`^第[${CN_NUM}]+条`),
    new RegExp(`^[\\(（][${CN_NUM}]+[\\)）]`),
  ],
  [
    /^第[0-9]+章/, /^第[0-9]+节/,
    /^[0-9]{0,2}[\. 、]/,
    /^[0-9]{0,2}\.[0-9]{0,2}[^a-zA-Z/%~-]/,
    /^[0-9]{0,2}\.[0-9]{0,2}\.[0-9]{0,2}/,
    /^[0-9]{0,2}\.[0-9]{0,2}\.[0-9]{0,2}\.[0-9]{0,2}/,
  ],
  [
    new RegExp(`^第[${CN_NUM}]+章`),
    new RegExp(`^第[${CN_NUM}]+节`),
    new RegExp(`^[${CN_NUM}]+[ 、]`),
    new RegExp(`^[\\(（][${CN_NUM}]+[\\)）]`),
    /^[\(（][0-9]{0,2}[\)）]/,
  ],
  [
    /^PART (ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN)/,
    /^Chapter (I+V?|VI*|XI|IX|X)/,
    /^Section [0-9]+/, /^Article [0-9]+/,
  ],
];
// RAGFlow not_bullet 原文：排除"0 开头/数字+空格+数字量词/目录点线"这类伪编号行
const NOT_BULLET = [/^0/, /^[0-9]+ +[0-9~个只-]/, /^[0-9]+\.{2,}/];
const notBullet = (line) => NOT_BULLET.some((r) => r.test(line));
// RAGFlow bullets_category 原文逻辑：每行对每套体系最多计 1 分，取命中最多的体系；全 0 → -1
export function bulletsCategory(lines) {
  const hits = BULLET_PATTERN.map(() => 0);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || notBullet(line)) continue;
    for (let i = 0; i < BULLET_PATTERN.length; i++) {
      if (BULLET_PATTERN[i].some((p) => p.test(line))) { hits[i]++; break; }
    }
  }
  let best = -1, max = 0;
  for (let i = 0; i < hits.length; i++) if (hits[i] > max) { max = hits[i]; best = i; }
  return { category: best, hits, max };
}
// RAGFlow qa.py QUESTION_PATTERN 原文 11 条（问题编号行）
const QUESTION_PATTERN = [
  new RegExp(`^第([${CN_NUM}]+)问`),
  new RegExp(`^第([${CN_NUM}]+)条`),
  new RegExp(`^[\\(（]([${CN_NUM}]+)[\\)）]`),
  /^第([0-9]+)问/, /^第([0-9]+)条/,
  /^([0-9]{1,2})[\. 、]/,
  new RegExp(`^([${CN_NUM}]+)[ 、]`),
  /^[\(（]([0-9]{1,2})[\)）]/,
  /^QUESTION (ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN)/,
  /^QUESTION (I+V?|VI*|XI|IX|X)/,
  /^QUESTION ([0-9]+)/,
];
// RAGFlow qa.py rmPrefix 的前缀词表：问答前缀行（"问：/答：/Q:/A:"）
// 收紧（2026-12-02，实测依据）：RAGFlow 原版允许「前缀 + 空格」分隔，英文论文正文里
// `A "whatpu" is a small…`、`A Details of Common Crawl Filtering` 这类行会被当成答案行。
// 这里一律只认「前缀 + 冒号」（前缀与冒号之间允许 tab/空格），中英文同口径。
// 代价：无冒号的「问 xxx / 答 xxx」写法不再识别，但这类文档通常走两列表或编号问句路，实测无漏判。
const QA_Q_PREFIX = /^(问题|Question|Q|问)[\t ]*[:：]/i;
const QA_A_PREFIX = /^(答案|回答|Answer|A|答)[\t ]*[:：]/i;
// langchain MarkdownHeaderTextSplitter 的标题行判定（# 后必须跟空格；代码块内不算）
const mdHeadingLevel = (line) => {
  const m = /^(#{1,6})\s+\S/.exec(line);
  return m ? m[1].length : 0;
};
// 内容信号判定：返回 null（无明确结构信号，走库名兜底）或 {id, reason}
// 阈值（自定，标注为工程判断）：编号行 ≥5 且占比 ≥2% 才算"结构成体系"，防零星编号误判；
// markdown 标题 ≥3 才按标题切；两列行 ≥5 且过半才算真·问答表格。
export function contentParserSignal(text) {
  const t = String(text || '');
  if (!t.trim() || t.length < 20) return null;
  const lines = t.split('\n').map((s) => s.trim()).filter(Boolean);
  if (lines.length < 3) return null;

  // 1) 问答对信号（qa.py 两条路）：a. "问：/答："前缀行成对且占全文主体；b. txt/csv 两列行过半
  const qPrefix = lines.filter((l) => QA_Q_PREFIX.test(l)).length;
  const aPrefix = lines.filter((l) => QA_A_PREFIX.test(l)).length;
  // 占比阈值（自定，工程判断 + 实测依据 2026-12-02）：问答前缀行合计需占全文 ≥30% 才算「这篇就是问答稿」。
  // 只看绝对行数会出事：GPT-3 论文 2895 行里附录 few-shot 示例有问 24/答 36 行（占 2.1%），
  // 被误判 qa 后按问答对切碎成 553 片、中位数仅 28 字（作者名都被切成「问题：Tom B. Brown∗」），
  // 同卷跑分远低于 general；InstructGPT 同理（1.3%）。真问答稿这个比例通常 >80%。
  const qaRatio = (qPrefix + aPrefix) / lines.length;
  if (qPrefix >= 3 && aPrefix >= 3 && Math.min(qPrefix, aPrefix) >= 0.5 * Math.max(qPrefix, aPrefix)
    && qaRatio >= 0.3) {
    return { id: 'qa', reason: `内容为问答格式（问 ${qPrefix} 行 / 答 ${aPrefix} 行成对，占 ${(qaRatio * 100).toFixed(0)}%），按问答对切` };
  }
  const tab2 = lines.filter((l) => l.split('\t').length === 2).length;
  const comma2 = lines.filter((l) => l.split(',').length === 2).length;
  const pairs = Math.max(tab2, comma2);
  if (pairs >= 5 && pairs >= lines.length * 0.5) {
    return { id: 'qa', reason: `内容为两列问答表（${pairs}/${lines.length} 行恰好两列），按问答对切` };
  }
  // 问题编号行（QUESTION_PATTERN）+ 问号密度：编号问句成体系才认 qa
  const qBull = lines.filter((l) => !notBullet(l) && QUESTION_PATTERN.some((p) => p.test(l)) && /[？?]\s*$/.test(l)).length;
  // 同样加占比（工程判断）：长文里零星几个编号问句（练习题、附录示例）不该压过正文的编号层级
  if (qBull >= 5 && qBull / lines.length >= 0.1) {
    return { id: 'qa', reason: `内容含 ${qBull} 个编号问句（第X问/QUESTION N），按问答对切` };
  }

  // 2) markdown 标题层级（langchain 逻辑：# 行 + 代码块排除）
  let mdHeads = 0, inCode = false;
  for (const l of lines) {
    if (l.startsWith('```')) { inCode = !inCode; continue; }
    if (!inCode && mdHeadingLevel(l)) mdHeads++;
  }
  if (mdHeads >= 3) {
    return { id: 'manual', reason: `内容含 ${mdHeads} 个 Markdown 标题（#/##…），按标题层级切` };
  }

  // 3) 编号体系（RAGFlow bullets_category）：法条体系(0/2)或英文章节(3) → laws；数字编号(1) → manual
  const { category, hits, max } = bulletsCategory(lines);
  const ratio = max / lines.length;
  if (category >= 0 && max >= 5 && ratio >= 0.02) {
    // 工程修正（超出 RAGFlow 原版，实测依据）：制度文档常见「第X条」骨架 + 条内「1. 2. 3.」细目，
    // 细目行数会压过条款行数（薪酬制度实测 18 vs 16），原版取最大会误判 manual。
    // 法条骨架（编/章/节/条）是更强信号：只要法条体系自身成体系（≥5 行且占比 ≥2%）就优先 laws。
    const lawBest = Math.max(hits[0], hits[2], hits[3]);
    if (lawBest >= 5 && lawBest / lines.length >= 0.02) {
      return { id: 'laws', reason: `内容按「第X章/节/条」编号成文（${lawBest} 个编号行，占 ${(lawBest / lines.length * 100).toFixed(0)}%），按条款切` };
    }
    if (category === 1) {
      return { id: 'manual', reason: `内容为数字编号层级结构（${max} 个编号行），按标题层级切` };
    }
  }
  return null;
}

// ---------- P1-5b 1b：上传时自动选解析器 ----------
// 优先级（2026-12-02 升级）：扫描版/图片警告 > 内容信号（看正文结构，开源方法）> 后缀 + 库名关键词兜底。
// probe：/rag/doc-text 的返回 {scanned, image, chars, text?}；带 text 才做内容判定。
// 返回 {id, reason, warn?}；warn 表示引擎现有模板搞不定（扫描版/图片需 OCR），要明示用户。
export function suggestParser(filename, dsName, probe = null) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  const byCat = defaultParserFor(dsName);
  const catLabel = parserLabel(byCat);
  if (['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff'].includes(ext)) {
    // probe.ocr=true：代理已用百炼视觉模型读出文字（2026-12-02），内容信号可用
    if (probe?.ocr && probe?.text) {
      const sig = contentParserSignal(probe.text);
      if (sig) return { ...sig, reason: sig.reason + '（图片经 OCR 识别）' };
      return { id: 'general', reason: '图片经 OCR 识别出文字，按固定切片解析', warn: 'OCR 识别可能有误差，入库后建议抽查切片内容' };
    }
    return { id: 'general', reason: '图片文件：文字需 OCR 识别', warn: '引擎当前模板不含 OCR，图片内容可能读不进来；配置百炼 Key 后代理可自动 OCR，或转成文本后再传' };
  }
  if (ext === 'pdf' && (probe?.scanned || (probe && !probe.image && !(probe.chars > 0)))) {
    // 扫描 PDF 但代理已 OCR 出文字：按 OCR 文本的内容信号推荐（注明 OCR 来源）
    if (probe?.ocr && probe?.text) {
      const sig = contentParserSignal(probe.text);
      if (sig) return { ...sig, reason: sig.reason + '（扫描件经 OCR 识别）', warn: 'OCR 识别可能有误差，入库后建议抽查切片内容' };
      return { id: 'general', reason: '扫描件经 OCR 识别出文字，按固定切片解析', warn: 'OCR 识别可能有误差，入库后建议抽查切片内容' };
    }
    return { id: 'general', reason: '扫描版 PDF：无文字层', warn: '提取不到文字层，普通解析读进来是空的；配置百炼 Key 后代理可自动逐页 OCR，或先转成文字版 PDF' };
  }
  // 内容信号优先：正文里有明确结构就按结构选，库名只作兜底（治《劳动合同法》进问答库这类误判）
  const structural = ['pdf', 'txt', 'md', 'markdown', 'docx', 'doc', 'html', 'htm'];
  if (structural.includes(ext) && probe?.text) {
    const sig = contentParserSignal(probe.text);
    if (sig) {
      if (byCat !== 'general' && byCat !== sig.id) {
        sig.reason += `（库名提示「${catLabel}」，以内容为准）`;
      }
      return sig;
    }
  }
  // 表格文件的特例：两列问答表内容信号成立时推荐 qa（qa.py 原生支持 excel/csv 两列）
  if (['xlsx', 'xls', 'csv'].includes(ext)) {
    if (probe?.text) {
      const sig = contentParserSignal(probe.text);
      if (sig?.id === 'qa') return sig;
    }
    return { id: 'general', reason: '表格文件：按行块切（表格无标题层级，结构模板不适用）' };
  }
  if (ext === 'pdf') {
    if (byCat !== 'general') return { id: byCat, reason: `PDF 有文字层 + 库类别推荐「${catLabel}」` };
    return { id: 'general', reason: 'PDF 有文字层，按固定切片解析' };
  }
  if (['md', 'markdown', 'docx', 'doc', 'html', 'htm'].includes(ext)) {
    if (byCat === 'qa') return { id: 'qa', reason: `${ext.toUpperCase()} + FAQ 库：按问答对切` };
    if (byCat === 'laws') return { id: 'laws', reason: `${ext.toUpperCase()} + 制度法规库：按条款切` };
    return { id: 'manual', reason: `${ext.toUpperCase()} 有标题结构：按标题层级切` };
  }
  if (['pptx', 'ppt'].includes(ext)) {
    return { id: 'general', reason: '幻灯片：按页内容切（无长文标题结构）' };
  }
  if (ext === 'txt') {
    return byCat !== 'general' ? { id: byCat, reason: `TXT + 库类别推荐「${catLabel}」` } : { id: 'general', reason: '纯文本：按固定切片' };
  }
  return { id: byCat, reason: `按库类别推荐「${catLabel}」` };
}

// 文档状态映射（照实测规则，不自行发明）
export function docStatus(doc) {
  const s = String(doc?.ingestion_status || '').toUpperCase();
  const p = Number(doc?.progress ?? 0);
  // UNSTART 优先判"未开始"（2026-12-07 修 bug：引擎对所有文档恒回 status='1'（可用标记），
  // 旧逻辑把 status==='1' 当已完成，导致刚上传未解析的文档显示"已完成"。
  // ingestion_status 是解析状态真相源，UNSTART 时无论 status/progress 一律 pending。）
  if (s === 'UNSTART' || s === '' ) {
    // 无 ingestion_status 的旧数据才回退看 progress/status
    if (!s && (p === 1 || doc?.status === '1')) return 'done';
    return 'pending';
  }
  // STOPPED（用户/系统停止，progress=-1）要在 p<0 之前判：它是"未开始"不是"失败"
  if (s === 'STOPPED' || s === 'STOPPING') return 'pending';
  if (s === 'FAILED' || s === 'FAIL' || p < 0) return 'failed';
  if (s === 'SCHEDULED') return 'queued';
  if (s === 'RUNNING' || (p > 0 && p < 1)) return 'parsing';
  if (s === 'COMPLETED' || p === 1) return 'done';
  return 'pending';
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
