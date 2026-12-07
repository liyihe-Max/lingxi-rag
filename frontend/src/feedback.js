// P1-7 问答反馈闭环：Chat 气泡 👍👎 → localStorage → 评测页"真实错题"一键转考卷。
//
// 设计要点：
//   · 每条反馈存完整现场（问题/回答/引用切片/会话/增强开关），转考卷时不需要回会话找
//   · 👎 必选原因（答非所问/编造/没找到/其他），原因是后续 badcase 归因的关键字段
//   · 转考卷：question=原问题；expected_answer=用户修正答案（必填——坏答案不能当标准答案）；
//     evidence=被踩回答当时命中的首条切片原文（供逐字质检/人工核对），target_doc=该切片来源文档
//   · 转过的反馈打 convertedTo 标记，避免重复入卷；👍 只计数不进错题列表
//   · 上限 500 条，超出丢最旧（localStorage 配额保护）

const FB_KEY = 'lingxi_chat_feedback_v1';
const FB_MAX = 500;

// 👎 原因枚举（label 进考卷备注，key 稳定存储）
export const FB_REASONS = [
  { key: 'irrelevant', label: '答非所问' },
  { key: 'fabricated', label: '编造/与原文不符' },
  { key: 'notfound', label: '没找到（库里明明有）' },
  { key: 'other', label: '其他' },
];
export const fbReasonLabel = (key) => FB_REASONS.find((r) => r.key === key)?.label || key || '';

export function loadFeedback() {
  try {
    const arr = JSON.parse(localStorage.getItem(FB_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function persistFb(list) {
  try {
    localStorage.setItem(FB_KEY, JSON.stringify(list.slice(0, FB_MAX)));
    import('./sync.js').then(({ pushUserData }) => import('./api.js').then((api) => pushUserData(FB_KEY, api.getSavedUser()?.id)));
    return true;
  } catch { return false; }
}

// 按消息 id upsert（同一回答改反馈=覆盖；撤销=remove）
export function saveFeedback(entry) {
  const list = loadFeedback().filter((x) => x.msgId !== entry.msgId);
  const item = { ...entry, id: entry.id || `fb_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, ts: entry.ts || Date.now() };
  return persistFb([item, ...list]) ? item : null;
}

export function removeFeedback(msgId) {
  return persistFb(loadFeedback().filter((x) => x.msgId !== msgId));
}

export function getFeedbackByMsg(msgId) {
  return loadFeedback().find((x) => x.msgId === msgId) || null;
}

// 转考卷后打标记（testsetId + 转入时间）
export function markConverted(msgIds, testsetId) {
  const set = new Set(msgIds);
  return persistFb(loadFeedback().map((x) => (set.has(x.msgId) ? { ...x, convertedTo: testsetId, convertedAt: Date.now() } : x)));
}

// 👎 且未转考卷的（可转列表），新踩在前
export function pendingBadFeedback() {
  return loadFeedback().filter((x) => x.rating === 'down' && !x.convertedTo);
}

// 反馈统计：{ up, down, converted }
export function feedbackStats() {
  const list = loadFeedback();
  return {
    up: list.filter((x) => x.rating === 'up').length,
    down: list.filter((x) => x.rating === 'down').length,
    converted: list.filter((x) => x.rating === 'down' && x.convertedTo).length,
  };
}
