import React, { useEffect, useState } from 'react';
import Icon from '../icons.jsx';
import * as api from '../api.js';
import { useStore } from '../store.jsx';
import { Modal, Field, Confirm, Loading } from '../ui.jsx';

// P2-8 账号与权限（仅管理员可见，2026-12-04 按参考产品改成表格式）。
// 三档角色：只读 viewer / 可编辑 editor / 管理员 admin；下载权限独立开关。
// 密码列默认全 *，点眼睛向管理员回显明文（后端可逆密文，仅 admin 接口可取）。
// 权限在后端强制（检索层过滤 + 只读禁写 + 下载拦截），这里只是管理入口。

const ROLE_LABEL = { viewer: '只读', editor: '可编辑', admin: '管理员', developer: '开发者' };

function UserFormModal({ user, datasets, onClose, onSaved, toast }) {
  const editing = !!user;
  const [username, setUsername] = useState(user?.username || '');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState(user?.role || 'editor');
  const [download, setDownload] = useState(user ? user.download !== false : true);
  const [picked, setPicked] = useState(() => new Set(user?.datasets || []));
  const [busy, setBusy] = useState(false);

  const toggle = (id) => setPicked((p) => {
    const n = new Set(p);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });

  const submit = async () => {
    if (busy) return;
    if (!editing && !username.trim()) { toast('请填写账号', 'error'); return; }
    if ((!editing || password) && password.length < 6) { toast('密码至少 6 位', 'error'); return; }
    setBusy(true);
    try {
      if (editing) {
        const body = { id: user.id, role, download, datasets: [...picked] };
        if (password) body.password = password;
        await api.updateUser(body);
        toast('账号已更新');
      } else {
        await api.createUser({ username: username.trim(), password, role, download, datasets: [...picked] });
        toast(`账号 ${username.trim()} 已创建`);
      }
      onSaved();
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
      setBusy(false);
    }
  };

  return (
    <Modal title={editing ? `编辑账号 · ${user.username}` : '添加账号'} onClose={onClose} wide footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? '保存中…' : '保存'}</button>
      </>
    }>
      {!editing && (
        <Field label="账号" required hint="2~32 位，中英文/数字/_-">
          <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="如：xiaomei" />
        </Field>
      )}
      <Field label={editing ? '重置密码（留空则不改）' : '初始密码'} required={!editing} hint="至少 6 位；重置后该账号所有登录失效">
        <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
      </Field>
      <Field label="角色" hint="只读：仅浏览与问答；可编辑：+ 建库/传文件/改切片/管会话；管理员：全量 + 本管理页">
        <select className="select" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="viewer">只读</option>
          <option value="editor">可编辑</option>
          <option value="admin">管理员</option>
        </select>
      </Field>
      <Field label="下载权限" hint="只读恒禁下载；管理员恒可下载；可编辑账号可自由设置">
        <select className="select" value={role === 'viewer' || !download ? 'deny' : 'allow'}
          disabled={role === 'viewer' || role === 'admin'}
          onChange={(e) => setDownload(e.target.value === 'allow')}>
          <option value="allow">允许</option>
          <option value="deny">禁止</option>
        </select>
      </Field>
      {role !== 'admin' && (
        <Field label={`授权知识库（已选 ${picked.size} / ${datasets.length}）`} hint="只能看到/检索/问答/出题于勾选的库；会话与出题任务按创建者自动隔离">
          <div className="ds-picker">
            {datasets.length === 0 && <span className="muted" style={{ fontSize: 13 }}>暂无知识库</span>}
            {datasets.map((d) => (
              <label key={d.id} className={`ds-pick${picked.has(d.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} />
                <span>{d.name}</span>
              </label>
            ))}
          </div>
        </Field>
      )}
    </Modal>
  );
}

// 重置密码弹窗（操作列只留重置密码+删除，2026-12-04 用户拍板）。
// 重置即踢全部登录态（后端行为），弹窗里明示。
function ResetPwModal({ user, onClose, onSaved, toast }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    if (pw.length < 6) { toast('新密码至少 6 位', 'error'); return; }
    setBusy(true);
    try {
      await api.updateUser({ id: user.id, password: pw });
      toast(`${user.username} 密码已重置，其所有登录态已失效`);
      onSaved();
    } catch (e) {
      toast(`重置失败：${e.message}`, 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title={`重置密码 · ${user.username}`} onClose={onClose} footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? '重置中…' : '重置密码'}</button>
      </>
    }>
      <Field label="新密码" required hint="至少 6 位；重置后该账号所有登录态立即失效，需重新登录">
        <input className="input" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
      </Field>
    </Modal>
  );
}

// 授权知识库单元格：非 admin 可点开勾选（即时保存）；admin 恒显示「所有知识库」
function DsCell({ user, datasets, onSaved, toast }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState(() => new Set(user.datasets || []));
  const [busy, setBusy] = useState(false);
  if (user.role === 'admin' || user.role === 'developer') return <span className="muted">所有知识库</span>;
  const toggle = (id) => setPicked((p) => {
    const n = new Set(p);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.updateUser({ id: user.id, datasets: [...picked] });
      toast(`${user.username} 授权知识库已更新（${picked.size} 个）`);
      setOpen(false);
      onSaved();
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="btn-link" onClick={() => { setPicked(new Set(user.datasets || [])); setOpen(true); }}>
        {(user.datasets || []).length === 0 ? <span className="muted">未授权 · 点击设置</span> : `${user.datasets.length} 个库 · 点击修改`}
      </button>
      {open && (
        <Modal title={`授权知识库 · ${user.username}`} onClose={() => setOpen(false)} wide footer={
          <>
            <button className="btn" onClick={() => setOpen(false)}>取消</button>
            <button className="btn btn-primary" onClick={save} disabled={busy}>{busy ? '保存中…' : `保存（已选 ${picked.size}）`}</button>
          </>
        }>
          <p className="muted" style={{ fontSize: 12.5, margin: '0 0 10px' }}>
            该账号只能看到/检索/问答于勾选的知识库；会话与出题任务按创建者自动隔离。
          </p>
          <div className="ds-picker">
            {datasets.length === 0 && <span className="muted" style={{ fontSize: 13 }}>暂无知识库</span>}
            {datasets.map((d) => (
              <label key={d.id} className={`ds-pick${picked.has(d.id) ? ' on' : ''}`}>
                <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} />
                <span>{d.name}</span>
              </label>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}

// 密码单元格：默认 ********，眼睛切换明文（明文按需向后端取，取过缓存）
function PwCell({ uid, toast }) {
  const [shown, setShown] = useState(false);
  const [pw, setPw] = useState(null);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (shown) { setShown(false); return; }
    if (pw != null) { setShown(true); return; }
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.revealPassword(uid);
      setPw(r.password);
      setShown(true);
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="pw-cell">
      <span className={`pw-text${shown ? ' shown' : ''}`}>{shown ? pw : '********'}</span>
      <button className="pw-eye" onClick={toggle} title={shown ? '隐藏密码' : '查看密码'} aria-label={shown ? '隐藏密码' : '查看密码'}>
        <Icon name={busy ? 'refresh' : 'eye'} size={14} className={busy ? 'spin' : ''} />
        {shown && <span className="pw-eye-slash" />}
      </button>
    </span>
  );
}

export default function UsersAdmin() {
  const { datasets, toast } = useStore();
  const [users, setUsers] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState(null); // {user?} 添加
  const [del, setDel] = useState(null);
  const [resetPw, setResetPw] = useState(null);
  const [savingId, setSavingId] = useState('');
  const meId = api.getSavedUser()?.id;

  const load = async () => {
    try {
      const r = await api.listUsers();
      setUsers(r.users || []);
      setError('');
    } catch (e) {
      setError(e.message);
      setUsers([]);
    }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line

  // 行内下拉即改即存（角色/下载），失败回滚靠重新 load
  const patchUser = async (u, body, okMsg) => {
    setSavingId(u.id);
    try {
      await api.updateUser({ id: u.id, ...body });
      toast(okMsg);
      await load();
    } catch (e) {
      toast(`修改失败：${e.message}`, 'error');
      await load();
    } finally {
      setSavingId('');
    }
  };

  return (
    <div className="card card-pad" style={{ marginTop: 16 }}>
      <div className="ua-head">
        <div>
          <h3 className="card-title"><Icon name="settings" size={16} />账号与权限</h3>
          <p className="card-sub">
            账号按下载权限可自由设置；只读账号仅能浏览与问答，管理员身份可下载。密码默认隐藏，点眼睛可查看。
          </p>
        </div>
        <button className="btn btn-primary btn-sm" onClick={() => setForm({})}>
          <Icon name="plus" size={13} />添加
        </button>
      </div>
      {users === null ? <Loading text="加载账号…" /> : error ? (
        <p className="muted" style={{ fontSize: 13 }}>加载失败：{error}</p>
      ) : (
        <div className="ua-table-wrap">
          <table className="ua-table">
            <thead>
              <tr>
                <th>账号</th>
                <th>密码</th>
                <th>角色</th>
                <th>下载</th>
                <th>授权知识库</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <span className="ua-name">{u.username}</span>
                    {u.id === meId && <span className="ua-self">(self)</span>}
                    {u.online > 0 && <span className="ua-online" title={`${u.online} 个登录态在线`}>· 在线 {u.online}</span>}
                  </td>
                  <td><PwCell uid={u.id} toast={toast} /></td>
                  <td>
                    {u.role === 'developer' ? (
                      <span className="role-tag admin" title="内置开发者账号，角色不可修改">开发者</span>
                    ) : (
                      <select
                        className="select select-sm"
                        value={u.role}
                        disabled={savingId === u.id}
                        onChange={(e) => patchUser(u, { role: e.target.value }, `${u.username} 角色已改为「${ROLE_LABEL[e.target.value]}」`)}
                      >
                        <option value="viewer">只读</option>
                        <option value="editor">可编辑</option>
                        <option value="admin">管理员</option>
                      </select>
                    )}
                  </td>
                  <td>
                    <select
                      className="select select-sm"
                      value={u.role === 'viewer' || u.download === false ? 'deny' : 'allow'}
                      disabled={savingId === u.id || u.role === 'admin' || u.role === 'developer' || u.role === 'viewer'}
                      title={u.role === 'admin' || u.role === 'developer' ? '管理员/开发者恒可下载' : u.role === 'viewer' ? '只读恒禁下载' : undefined}
                      onChange={(e) => patchUser(u, { download: e.target.value === 'allow' }, `${u.username} 下载权限已${e.target.value === 'allow' ? '允许' : '禁止'}`)}
                    >
                      <option value="allow">允许</option>
                      <option value="deny">禁止</option>
                    </select>
                  </td>
                  <td className="ua-ds">
                    <DsCell user={u} datasets={datasets} onSaved={load} toast={toast} />
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button className="btn btn-sm" onClick={() => setResetPw(u)}>重置密码</button>
                    {u.id !== meId && u.role !== 'developer' && (
                      <> <button className="btn btn-sm btn-danger" onClick={() => setDel(u)}>删除</button></>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {form && (
        <UserFormModal
          user={form.user}
          datasets={datasets}
          toast={toast}
          onClose={() => setForm(null)}
          onSaved={() => { setForm(null); load(); }}
        />
      )}
      {resetPw && (
        <ResetPwModal
          user={resetPw}
          toast={toast}
          onClose={() => setResetPw(null)}
          onSaved={() => { setResetPw(null); load(); }}
        />
      )}
      {del && (
        <Confirm
          title={`删除账号 ${del.username}`}
          message="删除后该账号立即无法登录（所有登录态失效）。其创建的会话保留在系统里，仅管理员可见。此操作不可撤销。"
          onClose={() => setDel(null)}
          onConfirm={async () => {
            try {
              await api.deleteUser(del.id);
              toast(`账号 ${del.username} 已删除`);
              setDel(null);
              load();
            } catch (e) {
              toast(`删除失败：${e.message}`, 'error');
              setDel(null);
            }
          }}
        />
      )}
    </div>
  );
}
