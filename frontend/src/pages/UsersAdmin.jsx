import React, { useEffect, useState } from 'react';
import Icon from '../icons.jsx';
import * as api from '../api.js';
import { useStore } from '../store.jsx';
import { Modal, Field, Confirm, Loading } from '../ui.jsx';

// P2-8 用户与权限（仅管理员可见）。
// 权限口径：member 只见被勾选的知识库 + 自己创建的会话/出题任务；admin 全量。
// 后端在检索层强制过滤（不靠前端藏），这里只是管理入口。

function UserFormModal({ user, datasets, onClose, onSaved, toast }) {
  const editing = !!user;
  const [username, setUsername] = useState(user?.username || '');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState(user?.role || 'member');
  const [picked, setPicked] = useState(() => new Set(user?.datasets || []));
  const [busy, setBusy] = useState(false);

  const toggle = (id) => setPicked((p) => {
    const n = new Set(p);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });

  const submit = async () => {
    if (busy) return;
    if (!editing && !username.trim()) { toast('请填写用户名', 'error'); return; }
    if ((!editing || password) && password.length < 6) { toast('密码至少 6 位', 'error'); return; }
    setBusy(true);
    try {
      if (editing) {
        const body = { id: user.id, role, datasets: [...picked] };
        if (password) body.password = password;
        await api.updateUser(body);
        toast('用户已更新');
      } else {
        await api.createUser({ username: username.trim(), password, role, datasets: [...picked] });
        toast(`用户 ${username.trim()} 已创建`);
      }
      onSaved();
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
      setBusy(false);
    }
  };

  return (
    <Modal title={editing ? `编辑用户 · ${user.username}` : '新建用户'} onClose={onClose} wide footer={
      <>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? '保存中…' : '保存'}</button>
      </>
    }>
      {!editing && (
        <Field label="用户名" required hint="2~32 位，中英文/数字/_-">
          <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="如：xiaomei" />
        </Field>
      )}
      <Field label={editing ? '重置密码（留空则不改）' : '初始密码'} required={!editing} hint="至少 6 位；重置后该用户所有登录失效">
        <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
      </Field>
      <Field label="角色" hint="管理员：全量可见 + 用户管理；成员：只见下方勾选的知识库">
        <select className="select" value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="member">成员（member）</option>
          <option value="admin">管理员（admin）</option>
        </select>
      </Field>
      {role === 'member' && (
        <Field label={`授权知识库（已选 ${picked.size} / ${datasets.length}）`} hint="成员只能看到/检索/问答/出题于勾选的库；会话与出题任务按创建者自动隔离">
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

export default function UsersAdmin() {
  const { datasets, toast } = useStore();
  const [users, setUsers] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState(null); // {user?} 新建/编辑
  const [del, setDel] = useState(null);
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

  const dsName = (id) => datasets.find((d) => d.id === id)?.name || id.slice(0, 8) + '…';

  return (
    <div className="card card-pad" style={{ marginTop: 16 }}>
      <h3 className="card-title"><Icon name="settings" size={16} />用户与权限</h3>
      <p className="card-sub">
        多用户登录 · 知识库级权限（权限在检索层强制过滤，成员看不到未授权的库，也检索不到其内容）
      </p>
      {users === null ? <Loading text="加载用户…" /> : error ? (
        <p className="muted" style={{ fontSize: 13 }}>加载失败：{error}</p>
      ) : (
        <>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
            <button className="btn btn-primary btn-sm" onClick={() => setForm({})}>
              <Icon name="spark" size={13} />新建用户
            </button>
          </div>
          {users.map((u) => (
            <div key={u.id} className="user-row">
              <div className="user-avatar">{u.username.slice(0, 1).toUpperCase()}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>
                  {u.username}
                  {u.id === meId && <span className="muted" style={{ fontWeight: 400 }}>（我）</span>}
                  <span className={`role-tag ${u.role === 'admin' ? 'admin' : ''}`} style={{ marginLeft: 8 }}>
                    {u.role === 'admin' ? '管理员' : '成员'}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  {u.role === 'admin'
                    ? '全部知识库'
                    : (u.datasets || []).length === 0
                      ? '未授权任何知识库（登录后看不到库）'
                      : `授权 ${u.datasets.length} 个库：${u.datasets.slice(0, 3).map(dsName).join('、')}${u.datasets.length > 3 ? ' …' : ''}`}
                </div>
              </div>
              <button className="btn btn-sm" onClick={() => setForm({ user: u })}>编辑</button>
              {u.id !== meId && (
                <button className="btn btn-sm btn-danger" onClick={() => setDel(u)}>删除</button>
              )}
            </div>
          ))}
        </>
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
      {del && (
        <Confirm
          title={`删除用户 ${del.username}`}
          message="删除后该用户立即无法登录（所有登录态失效）。其创建的会话保留在系统里，仅管理员可见。此操作不可撤销。"
          onClose={() => setDel(null)}
          onConfirm={async () => {
            try {
              await api.deleteUser(del.id);
              toast(`用户 ${del.username} 已删除`);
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