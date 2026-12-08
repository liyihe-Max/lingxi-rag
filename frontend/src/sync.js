// 服务端用户数据同步（2026-12-07 迁服务端）：
// localStorage 保留为同步缓存（读写路径不变），登录后从服务端拉取覆盖本地，
// 本地变更防抖推回服务端。跨设备可见；离线时本地仍可用，登录后补推。
//
// kind 映射：messages / testsets / evals / feedback
const LS_TO_KIND = {
  lingxi_msgs_v1: 'messages',        // 按账号分桶 {uid: {chatId: [...]}}
  lingxi_custom_testsets_v1: 'testsets',
  lingxi_eval_tasks_v1: 'evals',
  lingxi_chat_feedback_v1: 'feedback',
};

let pullDone = false;

async function apiGet(kind) {
  const { getToken } = await import('./api.js');
  const res = await fetch(`/rag/userdata?kind=${kind}`, { headers: { 'X-Auth-Token': getToken() } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function apiPut(kind, value) {
  const { getToken } = await import('./api.js');
  const res = await fetch('/rag/userdata', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': getToken() },
    body: JSON.stringify({ kind, value }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// 登录/刷新后调用：服务端有数据则覆盖本地缓存；服务端没有而本地有则补推（首次迁移）
export async function pullUserData(uid) {
  if (pullDone || !uid) return;
  pullDone = true;
  for (const [lsKey, kind] of Object.entries(LS_TO_KIND)) {
    try {
      const r = await apiGet(kind);
      const remote = r?.value;
      const localRaw = localStorage.getItem(lsKey);
      // 空数组/空对象不算"服务端有数据"（2026-12-08 修：新部署服务端初始 []
      // 覆盖本地历史，跑分/考卷看起来"没了"）；本地有内容则合并后补推
      const remoteEmpty = remote == null || remote === '' ||
        (Array.isArray(remote) && remote.length === 0) ||
        (typeof remote === 'object' && !Array.isArray(remote) && Object.keys(remote).length === 0);
      if (!remoteEmpty) {
        // messages 按账号分桶：只覆盖本账号桶，保留其他账号本地桶
        if (kind === 'messages') {
          let all = {};
          try { all = JSON.parse(localRaw || '{}'); } catch { /* ignore */ }
          all[uid] = remote;
          localStorage.setItem(lsKey, JSON.stringify(all));
        } else if (Array.isArray(remote) && localRaw) {
          // 列表类按 id 合并（服务端优先同 id），防任一端历史被整表覆盖
          let local = [];
          try { local = JSON.parse(localRaw) || []; } catch { /* ignore */ }
          const seen = new Map();
          for (const x of local) if (x && x.id) seen.set(x.id, x);
          for (const x of remote) if (x && x.id) seen.set(x.id, x);
          const merged = [...seen.values()];
          localStorage.setItem(lsKey, JSON.stringify(merged));
          if (merged.length > remote.length) await apiPut(kind, merged).catch(() => {});
        } else {
          localStorage.setItem(lsKey, JSON.stringify(remote));
        }
      } else if (localRaw) {
        // 服务端空、本地有 → 首次迁移补推
        let val = JSON.parse(localRaw);
        if (kind === 'messages') val = val?.[uid] ?? null;
        if (val != null) await apiPut(kind, val).catch(() => {});
      }
    } catch { /* 离线静默：本地缓存仍可用 */ }
  }
  // 拉取完成后通知 store 重读消息缓存
  window.dispatchEvent(new Event('lingxi-userdata-pulled'));
}

// 本地变更后调用：防抖 800ms 推服务端
const timers = {};
export function pushUserData(lsKey, uid) {
  const kind = LS_TO_KIND[lsKey];
  if (!kind || !uid) return;
  clearTimeout(timers[kind]);
  timers[kind] = setTimeout(async () => {
    try {
      let val = JSON.parse(localStorage.getItem(lsKey) || 'null');
      if (kind === 'messages') val = val?.[uid] ?? null;
      if (val == null) return;
      await apiPut(kind, val);
    } catch { /* 离线静默，下次变更再推 */ }
  }, 800);
}

export const SYNC_KEYS = LS_TO_KIND;
