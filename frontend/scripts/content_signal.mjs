// 内容信号判定单测（P1-5b 1c + 1d qa 误判回归）
// 运行：node scripts/content_signal.mjs（node 18+ 直接 import 前端 lib.js，无需构建）
// 语料全部自包含合成，不含受版权保护的论文/白皮书全文。
import { contentParserSignal, bulletsCategory, suggestParser, defaultParserFor } from '../src/lib.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
};

console.log('== 1. 合成用例：contentParserSignal ==');
// 法条结构（第X章/条）
const lawText = ['公司章程', '第一章 总则', '第一条 为规范公司行为制定本章程。', '第二条 公司名称。',
  '第二章 股份', '第三条 公司股份。', '第四条 注册资本。', '第五条 股东权利。', '第六条 股东义务。'].join('\n');
ok('法条文本 → laws', contentParserSignal(lawText)?.id === 'laws');
// 数字编号层级
const numText = ['操作手册', '1. 安装', '1.1 环境要求', '内容甲。', '1.2 依赖安装', '内容乙。',
  '2. 配置', '2.1 基础配置', '内容丙。', '2.2 高级配置', '内容丁。', '3. 启动', '3.1 命令行', '内容戊。'].join('\n');
ok('数字编号 → manual', contentParserSignal(numText)?.id === 'manual');
// markdown 标题
const mdText = ['# 产品手册', '简介文字。', '## 安装', '安装说明。', '## 配置', '配置说明。', '### 高级', '高级说明。'].join('\n');
ok('markdown 标题 → manual', contentParserSignal(mdText)?.id === 'manual');
// markdown 代码块内的 # 不算标题
const mdCode = ['# 标题一', '正文。', '## 标题二', '正文。', '```bash', '# 这是注释不是标题', '# 又一个注释', '# 再一个', '```'].join('\n');
ok('代码块内 # 排除（只 2 个真标题，不足 3）', contentParserSignal(mdCode) === null);
// 问答前缀成对
const qaText = ['问：怎么退货？', '答：七天内可退。', '问：运费谁出？', '答：质量问题商家出。',
  '问：多久到账？', '答：三到五个工作日。', '问：能换货吗？', '答：支持一次换货。'].join('\n');
ok('问答前缀成对 → qa', contentParserSignal(qaText)?.id === 'qa');
// 两列问答表（tab 分隔）
const qaTab = Array.from({ length: 8 }, (_, i) => `问题${i}是什么？\t这是答案${i}。`).join('\n');
ok('两列 tab 问答表 → qa', contentParserSignal(qaTab)?.id === 'qa');
// 编号问句
const qaBull = Array.from({ length: 6 }, (_, i) => `第${i + 1}问 如何办理业务${i}？\n答：按流程${i}办理。`).join('\n');
ok('编号问句 → qa', contentParserSignal(qaBull)?.id === 'qa');
// 纯散文无结构
const prose = ['今天天气很好。', '我们讨论了项目的进展。', '大家提出了很多建议。', '会议持续了两个小时。', '最后达成了共识。'].join('\n');
ok('纯散文 → null（走库名兜底）', contentParserSignal(prose) === null);
// 零星编号不成体系（<5 行命中）
const sparse = ['第一条 只有一条。', '普通段落一。', '普通段落二。', '普通段落三。', '普通段落四。', '普通段落五。'].join('\n');
ok('零星编号不误判 → null', contentParserSignal(sparse) === null);
// not_bullet：目录点线行排除
const toc = ['第一条 真正的条文。', '第二条 条文。', '第三条 条文。', '第四条 条文。', '第五条 条文。',
  '1.......... 5', '2.......... 8', '3.......... 12'].join('\n');
ok('目录点线行被排除仍判 laws', contentParserSignal(toc)?.id === 'laws');
// 英文法条
const engLaw = ['CONTRACT', 'PART ONE GENERAL', 'Article 1 Definitions.', 'Article 2 Scope.',
  'Article 3 Payment.', 'Article 4 Liability.', 'Article 5 Termination.', 'Section 1 Notices.'].join('\n');
ok('英文 Article/Section → laws', contentParserSignal(engLaw)?.id === 'laws');

console.log('== 1b. 问答误判回归（2026-12-02 推荐模板掉分根因二）==');
// 英文正文以 A + 空格开头，原版会当成答案行
const engProse = ['A "whatpu" is a small, furry animal native to Tanzania.',
  'A DetailsofCommonCrawlFiltering appears in the appendix.',
  'A number of factors influence this result.',
  'Q values are reported in Table 3.',
  'Question wording was held constant across trials.',
  '1. Introduction', '1.1 Background', '正文一。', '2. Method', '2.1 Setup', '正文二。', '3. Results'].join('\n');
ok('英文 A/Q 空格开头不误判 qa', contentParserSignal(engProse)?.id !== 'qa');
// 长文里夹少量真问答示例（附录 few-shot），占比 <30% 不该判 qa
const fewShot = [];
for (let i = 0; i < 200; i++) fewShot.push(`${i + 1}. 章节标题${i}`, `这是第${i}段正文内容，描述实验设置与结论。`);
for (let i = 0; i < 12; i++) fewShot.push(`Q: example question ${i}?`, `A: example answer ${i}.`);
ok('附录 few-shot 示例（占比 3%）不压过编号层级 → manual',
  contentParserSignal(fewShot.join('\n'))?.id === 'manual',
  `实际=${contentParserSignal(fewShot.join('\n'))?.id}`);
// 真问答稿：占比高，仍判 qa（防收紧过头）
const realFaq = Array.from({ length: 20 }, (_, i) => `问：业务问题${i}怎么办？\n答：按流程${i}处理。`).join('\n');
ok('真问答稿（占比 100%）仍判 qa', contentParserSignal(realFaq)?.id === 'qa');
const engFaq = Array.from({ length: 10 }, (_, i) => `Q: How to do ${i}?\nA: Follow step ${i}.`).join('\n');
ok('英文 Q:/A: 成对仍判 qa', contentParserSignal(engFaq)?.id === 'qa');
// 论文误判事故的最小复现：长论文（数字编号正文）+ 附录里少量真 Q:/A: 示例 +
// 以「A + 空格」开头的英文正文行。原版判 qa（丢八成内容），修复后应判 manual。
// 语料为结构等价的合成文本，不含论文原文。
const paperLike = [];
for (let i = 0; i < 400; i++) {
  paperLike.push(`${i + 1}. Section heading ${i}`);
  paperLike.push(`We evaluate the model on task ${i} and report results in Table ${i}.`);
  paperLike.push(`A number of factors influence this outcome, as discussed below.`);
  paperLike.push(`A "whatpu" is a small, furry animal native to Tanzania.`);
}
for (let i = 0; i < 24; i++) paperLike.push(`Q: sample question ${i}?`);
for (let i = 0; i < 36; i++) paperLike.push(`A: sample answer ${i}.`);
ok('论文长文 + 附录问答示例（占 2%）→ manual（不再误判 qa）',
  contentParserSignal(paperLike.join('\n'))?.id === 'manual',
  `实际=${contentParserSignal(paperLike.join('\n'))?.id}`);

console.log('== 2. bulletsCategory 与 RAGFlow 语义对齐 ==');
ok('法条体系 category=0', bulletsCategory(lawText.split('\n')).category === 0);
ok('无编号返回 -1', bulletsCategory(prose.split('\n')).category === -1);

console.log('== 3. suggestParser 优先级 ==');
// 内容压过库名：《劳动合同法》进 FAQ 库
ok('法律文本进 FAQ 库 → laws（内容为准）',
  suggestParser('劳动合同法.pdf', '客服FAQ问答库', { chars: lawText.length, text: lawText }).id === 'laws');
// 无内容信号时库名兜底
ok('散文进 FAQ 库 → qa（库名兜底）',
  suggestParser('说明.pdf', '客服FAQ问答库', { chars: prose.length, text: prose }).id === 'qa');
// 扫描版优先级最高
ok('扫描版 PDF → general + warn',
  !!suggestParser('扫描件.pdf', '法律法规', { scanned: true, chars: 0 }).warn);
// 图片警告
ok('图片 → general + warn', !!suggestParser('照片.png', '法律法规').warn);
// 两列 xlsx 问答表 → qa
ok('两列问答 xlsx → qa',
  suggestParser('faq.xlsx', '资料库', { chars: qaTab.length, text: qaTab }).id === 'qa');
// 普通表格仍 general
ok('普通多列 xlsx → general',
  suggestParser('报表.xlsx', '资料库', { chars: 100, text: '甲 乙 丙 丁\n1 2 3 4\n5 6 7 8\n9 10 11 12' }).id === 'general');
// 库名词表回归（此前 59 例的抽样）
ok('库名：规章制度 → laws', defaultParserFor('企业规章制度') === 'laws');
ok('库名：资料库2 → general（不误判）', defaultParserFor('资料库2') === 'general');
ok('库名：产品技术 → manual', defaultParserFor('产品技术') === 'manual');
ok('库名：客服FAQ → qa', defaultParserFor('客服FAQ问答库') === 'qa');

console.log('== 4. 真实文档结构等价回放（合成骨架，不含原文） ==');
// 制度/章程：「第X章/节/条」骨架 + 条内「1. 2. 3.」细目（细目行数压过条款，原版会误判 manual）
const zhidu = ['某公司员工薪酬管理制度', '第一章 总则'];
for (let i = 1; i <= 16; i++) {
  zhidu.push(`第${i}条 本条规定薪酬管理事项${i}。`);
  for (let j = 1; j <= 2; j++) zhidu.push(`${j}. 细目说明${i}-${j}。`);
}
ok('制度骨架 + 条内细目 → laws（法条骨架优先）', contentParserSignal(zhidu.join('\n'))?.id === 'laws');
// 白皮书/技术报告：数字编号层级为主 → manual
const whitepaper = ['某技术白皮书', '编写说明'];
for (let i = 1; i <= 40; i++) whitepaper.push(`${i}. 章节${i}`, `本章介绍技术方案${i}的架构与落地路径。`, `${i}.1 小节`, `小节内容${i}。`);
ok('白皮书数字编号层级 → manual', contentParserSignal(whitepaper.join('\n'))?.id === 'manual');
// 法律：条款密集
const falv = ['中华人民共和国某某法'];
for (let i = 1; i <= 60; i++) falv.push(`第${i}条 本法第${i}条规定的内容。`);
ok('法律条款密集 → laws', contentParserSignal(falv.join('\n'))?.id === 'laws');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
