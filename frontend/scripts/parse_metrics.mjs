// 解析质量四指标单测（照 OmniDocBench 口径：字覆盖 / 编辑距离 / 阅读顺序 / 表格结构）
// 运行：node scripts/parse_metrics.mjs（node 18+ 直接 import 前端模块，无需构建）
// 语料全部自包含合成，不含受版权保护的论文/白皮书全文。
//
// 【这组用例要守住什么】2026-12-02 实测冤案：
//   旧实现只有「最长连续子串」一个指标，把「字丢没丢」和「顺序对不对」混为一谈。
//   PDF 双栏把 "MODEL" 与 "BASE" 拆到两行、"Parameters" 断成 "Param-"+"eters"，
//   脚注整段插进句子中间 —— 一个字没丢，却被判「考卷依据有误」。
//   下面用合成语料复刻同样的噪声形态，确保这类题永远不再被误判。
import { readFileSync, existsSync } from 'node:fs';
import {
  normText, textCoverage, orderEditDistance, textEditDistance, orderPieces,
  longestHit, parseMetrics, classify, looksLikeTable, tableStructure, TH,
} from '../src/parseMetrics.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
};

console.log('== 1. 归一化 ==');
ok('去HTML标签', normText('<table><tr><td>持股 45.00%</td></tr></table>') === '持股45.00%');
ok('去标点空白', normText('MODEL BASE (L=12, H=768)') === 'modelbasel=12h=768');
ok('大小写统一', normText('ABC') === normText('abc'));

console.log('\n== 2. 字覆盖率：不受顺序影响（治冤案的关键）==');
{
  const ev = 'MODELBASE (L=12, H=768, A=12, Total Parameters=110M)';
  // 模拟双栏交错：词被拆行、断词连字符、中间插入邻栏句子
  const shuffled = 'tioninthissectionmodelbasel=12h=768frameworkpretraininga=12totalparamdur-eters=110m';
  const cov = textCoverage(ev, shuffled);
  const old = longestHit(normText(ev), normText(shuffled));
  console.log(`     字覆盖=${(cov.rate * 100).toFixed(0)}%  最长连续=${old.len}/${normText(ev).length}`);
  ok('乱序时字覆盖率仍高（≥80%）', cov.rate >= 0.8, `实际 ${(cov.rate * 100).toFixed(0)}%`);
  ok('乱序时最长连续显著偏低（旧指标会误判）', old.len / normText(ev).length < 0.6);
}
{
  // 整词通道必须靠原始空格切词：先归一化再切词会切出一个巨串，整词匹配失效
  const ev = 'alpha bravo charlie delta';
  const lib = 'zzz alpha zzz bravo zzz charlie zzz delta zzz';
  ok('词被拆散但全在 → 覆盖率100%', textCoverage(ev, lib).rate > 0.99);
}
{
  const ev = '职工累计工作已满1年不满10年的，年休假5天';
  const partial = '职工累计工作已满1年';
  const cov = textCoverage(ev, partial);
  ok('真丢字时覆盖率明显下降（<70%）', cov.rate < 0.7, `实际 ${(cov.rate * 100).toFixed(0)}%`);
}
{
  const ev = 'completely unrelated sentence about quantum physics';
  const lib = '公司考勤管理制度与年休假规定';
  ok('完全无关时覆盖率≈0', textCoverage(ev, lib).rate < 0.1);
}

console.log('\n== 3. 阅读顺序指标 ==');
{
  const ev = normText('aaaabbbbccccddddeeeeffffgggghhhh');
  const inorder = 'aaaabbbbccccddddeeeeffffgggghhhh';
  const reversed = 'hhhhggggffffeeeeddddccccbbbbaaaa';
  ok('顺序正确 dist=0', orderEditDistance(ev, inorder).dist === 0);
  ok('完全逆序 dist=1', orderEditDistance(ev, reversed).dist === 1);
  ok('少量插入仍接近0', orderEditDistance(ev, 'aaaabbbbccccXddddeeeeffffgggghhhh').dist <= 0.1);
}
{
  // 片段必须落在词边界上，否则跨词接缝会被误算成乱序
  const ps = orderPieces('alpha bravo charlie delta echo foxtrot');
  ok('词边界切片不跨词接缝', ps.every((p) => !/^[a-z]{0,2}$/.test(p)), JSON.stringify(ps));
}

console.log('\n== 4. 编辑距离 ==');
ok('相同=0', textEditDistance(normText('hello world'), normText('hello world'), 'helloworld') === 0);
{
  const d = textEditDistance(normText('abcdefghij'), normText('abcXdefghij'), 'abcdefghij');
  ok('插一字距离小', d > 0 && d < 0.2, `实际 ${d}`);
}

console.log('\n== 5. 表格结构 ==');
ok('识别HTML表格', looksLikeTable('<table><tr><td>a</td></tr></table>'));
ok('识别摘写型表格行', looksLikeTable('MethodA ... 19.8；MethodB ... 25.8'));
ok('普通句子不算表格', !looksLikeTable('This model has similar limitations to earlier ones.'));
{
  const t = tableStructure(
    '<table><tr><td>张某</td><td>22500000</td><td>45.00%</td></tr></table>',
    '<table><tr><td>张某</td><td>22500000</td><td>45.00%</td></tr><tr><td>李某</td><td>22125000</td><td>44.25%</td></tr></table>');
  ok('表格内容全命中时高分', t && t.score > 0.8, JSON.stringify(t));
}

console.log('\n== 6. 冤案形态回放（合成等价语料，决定性验收）==');
{
  // 形态A：双栏交错 + 下标拆行 + 断词连字符（对应真实 R-010）
  const ev = 'MODELBASE (L=12, H=768, A=12, Total Parameters=110M)；MODELARGE (L=24, H=1024, A=16, Total Parameters=340M)';
  const src = [
    'we will omit an exhaustive background descrip-',
    'tion of the model architecture and refer readers',
    'In this work, we denote the number of layers',
    'as L, the hidden size as H, and heads as A.',
    'tion in this section. There are two steps in our MODEL (L=12, H=768, A=12, Total Param-',
    'BASE',
    'framework: pre-training and fine-tuning. Dur- eters=110M) and MODEL (L=24, H=1024,',
    'LARGE',
    'ing pre-training, the model is trained on A=16, Total Parameters=340M) unlabeled data.',
  ].join('\n');
  const m = parseMetrics(ev, src);
  const v = classify(m);
  console.log(`     形态A 覆盖=${(m.coverage * 100).toFixed(0)}% 顺序=${(m.orderEdit * 100).toFixed(0)}% → ${v.kind}`);
  ok('双栏拆词不再判 absent', v.kind !== 'absent', `判成 ${v.kind}`);
  ok('双栏拆词字覆盖≥85%', m.coverage >= 0.85, `实际 ${(m.coverage * 100).toFixed(0)}%`);
  ok('归为解析侧而非考卷侧', ['order_broken', 'inserted', 'minor', 'exact'].includes(v.kind), v.kind);
}
{
  // 形态B：脚注整段插进句子中间（对应真实 P-007）
  const ev = 'The system has similar limitations to earlier models: it is not fully reliable, has a limited context window, and does not learn from experience.';
  const src = [
    'Despite its capabilities, the system has similar limitations to earlier models: it is not fully',
    'reliable, has a limited context window, and does not learn',
    '2 Please cite this work as "Technical Report, 2024". Additional authors and affiliations are listed in Appendix A.',
    'from experience. We discuss these limitations further in Section 5.',
  ].join('\n');
  const m = parseMetrics(ev, src);
  const v = classify(m);
  console.log(`     形态B 覆盖=${(m.coverage * 100).toFixed(0)}% 顺序=${(m.orderEdit * 100).toFixed(0)}% → ${v.kind}`);
  ok('脚注插入不再判 absent', v.kind !== 'absent', `判成 ${v.kind}`);
  ok('脚注插入字覆盖≥85%', m.coverage >= 0.85, `实际 ${(m.coverage * 100).toFixed(0)}%`);
  ok('判为 inserted（字没丢、中间有插入）', v.kind === 'inserted', v.kind);
}
{
  // 形态C：摘写拼接 + 源文件确实读不到的数值（对应真实 R-008，真问题不能放过）
  const ev = 'MethodA/LoRA ... 19.8±2.7；MethodB ... 25.8±2.2 (+30.3%)';
  const src = 'We propose Low-Rank Adaptation which freezes the pretrained weights and injects trainable rank decomposition matrices into each layer.';
  const m = parseMetrics(ev, src);
  const v = classify(m);
  console.log(`     形态C 覆盖=${(m.coverage * 100).toFixed(0)}% → ${v.kind}`);
  ok('真缺字仍被识别（覆盖<60%）', m.coverage < 0.6, `实际 ${(m.coverage * 100).toFixed(0)}%`);
  ok('真缺字判 absent/loss', ['absent', 'loss'].includes(v.kind), v.kind);
}

console.log('\n== 7. 顺序指标可靠度：样本不足时不许给假的安全感 ==');
{
  const ev = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november';
  const lib = 'zzz alpha bravo zzz oscar papa quebec romeo sierra tango uniform victor whiskey xray';
  const m = parseMetrics(ev, lib);
  ok('片段命中过少 → orderReliable=false', m.orderReliable === false,
    `found=${m.orderFound}/${m.orderPieces}`);
}
{
  const ev = 'aaaa1111 bbbb2222 cccc3333 dddd4444 eeee5555 ffff6666';
  const lib = 'ffff6666 eeee5555 dddd4444 cccc3333 bbbb2222 aaaa1111';
  const m = parseMetrics(ev, lib);
  const v = classify(m);
  ok('真乱序且证据充足 → order_broken', v.kind === 'order_broken', v.kind);
  ok('真乱序时字覆盖率仍为100%', m.coverage > 0.99);
}

console.log('\n== 6c. 顺序指标两道防伪（实测差点冤枉解析器）==');
{
  // 防伪①：通用短片段在别处先出现 → 全库 indexOf 会伪造乱序。
  // 锚定到最长命中片段附近后，只看这段原文真正所在的窗口。
  const ev = 'labelers significantly prefer our model to these baseline models in human evaluation';
  const noise = 'labelers are trained. prefer to ask. our model is small. these are notes. baseline runs. in human evaluation we ask labelers.';
  const real = 'In a separate study, labelers significantly prefer our model to these baseline models in human evaluation, consistent with prior work.';
  const lib = noise + ' ' + real;
  const m = parseMetrics(ev, lib);
  console.log(`     锚定后逆序=${(m.orderEdit * 100).toFixed(0)}% (${m.orderFound}/${m.orderPieces})`);
  ok('通用词在别处先出现不伪造乱序', m.orderEdit < TH.orderBad, `逆序 ${(m.orderEdit * 100).toFixed(0)}%`);
}
{
  // 防伪②：多句 evidence（推理题两句独立引文用「；」拼接），
  // 原文里后一句在前是正常的，不能要求整条 evidence 连续有序。
  const s1 = 'InstructGPT models make up information not present in the input about half as often as GPT-3';
  const s2 = 'On closed-domain tasks from our API prompt distribution, the output should not contain new information';
  const ev = `${s1}；${s2}`;
  const lib = `prefix text. ${s2}. middle text. ${s1}. suffix text.`;  // 库里顺序与 evidence 相反
  const m = parseMetrics(ev, lib);
  const v = classify(m);
  console.log(`     多句拼接 逆序=${(m.orderEdit * 100).toFixed(0)}% 各句=${JSON.stringify(m.orderPerSentence)} → ${v.kind}`);
  ok('多句拼接按句判顺序', Array.isArray(m.orderPerSentence) && m.orderPerSentence.length === 2);
  ok('两句各自有序则不判乱序', m.orderEdit < TH.orderBad, `逆序 ${(m.orderEdit * 100).toFixed(0)}%`);
  ok('多句拼接不判 order_broken', v.kind !== 'order_broken', v.kind);
}
{
  // 但句内真乱序仍要抓出来
  const s1 = 'alpha bravo charlie delta echo foxtrot golf hotel';
  const s2 = 'india juliet kilo lima mike november oscar papa';
  const ev = `${s1}；${s2}`;
  const lib = `${s2}. hotel golf foxtrot echo delta charlie bravo alpha.`;  // 第一句句内完全倒序
  const m = parseMetrics(ev, lib);
  console.log(`     句内真乱序 逆序=${(m.orderEdit * 100).toFixed(0)}% 各句=${JSON.stringify(m.orderPerSentence)}`);
  ok('句内真乱序仍被抓出', m.orderEdit >= TH.orderBad, `逆序 ${(m.orderEdit * 100).toFixed(0)}%`);
}

console.log('\n== 6d. 摘写型引文（含省略号）顺序不适用 ==');
{
  // 实测 40 题卷 R-002：省略号拼接的片段在原文里倒着出现，算出 38% 逆序，又冤枉解析器。
  const ev = 'we predicted the final loss ... by fitting a scaling law ... from models trained with less compute';
  const lib = 'prefix. from models trained with less compute. middle. the fitted scaling law predicted the final loss with high accuracy. suffix.';
  const m = parseMetrics(ev, lib);
  const v = classify(m);
  console.log(`     覆盖=${(m.coverage * 100).toFixed(0)}% 摘写标记=${m.orderExcerpted} reliable=${m.orderReliable} → ${v.kind}`);
  ok('含省略号标记为摘写型', m.orderExcerpted === true);
  ok('摘写型顺序不可靠（不据此定罪）', m.orderReliable === false);
  ok('摘写型不判 order_broken', v.kind !== 'order_broken', v.kind);
}
{
  // 多句里只有一句是摘写型 → 另一句仍要正常判顺序
  const s1 = 'alpha bravo charlie delta echo foxtrot golf hotel india';
  const s2 = 'we saw gains ... across many tasks ... with less compute';
  const m = parseMetrics(`${s1}；${s2}`, `${s2.replace(/ \.\.\. /g, ' ')} ${s1}`);
  ok('多句混合时仍给出各句结果', Array.isArray(m.orderPerSentence) && m.orderPerSentence.length === 2);
}
{
  // 不含省略号的正常引文，顺序照常判（不能因噎废食）
  const ev = 'alpha bravo charlie delta echo foxtrot golf hotel';
  const m = parseMetrics(ev, 'hotel golf foxtrot echo delta charlie bravo alpha');
  ok('无省略号仍正常判乱序', m.orderExcerpted === false && m.orderEdit >= TH.orderBad);
}

console.log('\n== 8. 分档边界 ==');
{
  const base = { exact: false, orderReliable: true, orderFound: 8, orderPieces: 10 };
  ok('exact 优先', classify({ ...base, exact: true, coverage: 1, orderEdit: 0, textEdit: 0 }).kind === 'exact');
  ok('高覆盖+乱序(证据足) → order_broken',
    classify({ ...base, coverage: 0.95, orderEdit: 0.4, textEdit: 0.3 }).kind === 'order_broken');
  ok('高覆盖+乱序但证据不足 → inserted',
    classify({ ...base, orderReliable: false, orderFound: 1, orderPieces: 9, coverage: 0.95, orderEdit: 0.4, textEdit: 0.3 }).kind === 'inserted');
  ok('高覆盖+微差 → minor',
    classify({ ...base, coverage: 0.97, orderEdit: 0.02, textEdit: 0.03 }).kind === 'minor');
  ok('中覆盖 → loss', classify({ ...base, coverage: 0.7, orderEdit: 0.1, textEdit: 0.4 }).kind === 'loss');
  ok('低覆盖 → absent', classify({ ...base, coverage: 0.2, orderEdit: 0.5, textEdit: 0.9 }).kind === 'absent');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);