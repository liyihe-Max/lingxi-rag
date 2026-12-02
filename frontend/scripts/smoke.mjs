// 冒烟检查：node scripts/smoke.mjs
// 覆盖：状态映射 / 引用下标兼容 / 常量与建库结构 / 前端零密钥零鉴权头。
import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  docStatus, resolveRef, refPage, buildParserConfig, PARSERS, defaultParserFor, parserUsesChunkParams,
  CHAT_DEFAULTS, CHUNKER_KEY, shortModel, isLocalModel, BENCHMARK_RUNS,
} from '../src/lib.js';

// 1. 文档状态映射（照实测规则）
assert.equal(docStatus({ ingestion_status: 'SCHEDULED', progress: 0 }), 'queued');
assert.equal(docStatus({ ingestion_status: 'UNSTART', progress: 0 }), 'pending');
assert.equal(docStatus({ ingestion_status: 'RUNNING', progress: 0.4 }), 'parsing');
assert.equal(docStatus({ progress: 0.5 }), 'parsing');
assert.equal(docStatus({ ingestion_status: 'COMPLETED', progress: 1 }), 'done');
assert.equal(docStatus({ progress: 1 }), 'done');
assert.equal(docStatus({ status: '1', progress: 0 }), 'done');
assert.equal(docStatus({ ingestion_status: 'FAILED', progress: 0.3 }), 'failed');
assert.equal(docStatus({ ingestion_status: 'FAIL' }), 'failed');
assert.equal(docStatus({ progress: -1 }), 'failed');

// 2. 引用下标：0 起优先，越界回退 1 起，缺失退化 null
const refs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
assert.equal(resolveRef(refs, 0).id, 'a');
assert.equal(resolveRef(refs, 2).id, 'c');
assert.equal(resolveRef(refs, 3).id, 'c'); // 1 起兼容：n=3 越界 → refs[2]
assert.equal(resolveRef(refs, 4), null);
assert.equal(resolveRef([], 0), null);
assert.equal(resolveRef(undefined, 1), null);
assert.equal(refPage({ positions: [[7, 1, 2, 3, 4]] }), 7);
assert.equal(refPage({ positions: [] }), null);
assert.equal(refPage(null), null);

// 3. 常量与建库结构
// 库列表改为从后端实时拉取（原 CATEGORY_MAP / CATEGORY_CHAT_IDS 硬编码已移除）
assert.equal(PARSERS.length, 5);
assert.deepEqual(PARSERS.map((p) => p.id), ['general', 'laws', 'manual', 'paper', 'qa']);
assert.equal(defaultParserFor('企业规章制度'), 'laws');
assert.equal(defaultParserFor('客服FAQ问答库'), 'qa');
assert.equal(defaultParserFor('资料库2'), 'general');
// 结构模板不吃「切片大小/重叠」参数
assert.ok(parserUsesChunkParams('general'));
assert.ok(!parserUsesChunkParams('laws'));
assert.deepEqual(buildParserConfig(128, 0, 'laws'), {});
assert.deepEqual(CHAT_DEFAULTS, { top_n: 20, similarity_threshold: 0, keywords_similarity_weight: 0.7 });
const pc = buildParserConfig(128, 0);
assert.deepEqual(pc[CHUNKER_KEY], { chunk_token_size: 128, overlapped_percent: 0 });
assert.ok(!('description' in pc), '建库结构不含 description');
assert.equal(shortModel('bge-m3:latest@localollama@Ollama'), 'bge-m3:latest');
assert.ok(isLocalModel('bge-m3:latest@localollama@Ollama'));
assert.ok(isLocalModel('bge-reranker-v2-m3@localrerank@Xinference'));
assert.ok(!isLocalModel('deepseek-ai/DeepSeek-V3.1@sf-baseline@SILICONFLOW'));
assert.equal(BENCHMARK_RUNS.length, 4);
assert.equal(BENCHMARK_RUNS.find((r) => r.best).acc, 0.92);

// 4. 前端源码扫描：零 Authorization 头、零完整 Key、零 mock 残留
const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const files = walk('src').filter((f) => /\.(js|jsx|css)$/.test(f));
let scanned = 0;
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  scanned++;
  assert.ok(!/Authorization/i.test(src), `${f} 不应出现 Authorization`);
  assert.ok(!/ragflow-[A-Za-z0-9]{8,}/.test(src), `${f} 不应出现完整 API Key`);
  assert.ok(!/sk-[A-Za-z0-9]{16,}/.test(src), `${f} 不应出现完整密钥`);
  assert.ok(!/seedDatasets|makeChunks|simulatedTest|retrieveChunks|buildAnswer|makeEvalResult/.test(src), `${f} 不应残留 mock 函数`);
  assert.ok(!/setTimeout\(\s*\(\)\s*=>\s*r\(/.test(src), `${f} 不应有假延迟`);
}
assert.ok(scanned >= 10, '应扫描全部前端源文件');
assert.ok(!files.some((f) => f.endsWith('data.js')), 'mock 数据文件 data.js 应已删除');

console.log(`SMOKE OK: 状态映射/引用兼容/常量结构 全部通过；扫描 ${scanned} 个源文件，零鉴权头零完整密钥零 mock 残留`);
