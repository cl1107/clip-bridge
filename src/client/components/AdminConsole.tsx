import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ACCOUNT_MARKER } from '../syncManager';
import { Mark, Icon } from './Symbols';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ALLOWED_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
  LIMITS,
  MAX_TTL_SECONDS,
  SESSION_POLICY,
  type AllowedTtlSeconds,
} from '../../shared/constants';
import type {
  AdminOverviewResponse,
  AdminUserSummary,
} from '../../shared/types';
import { AdminBridgeApi, ApiClientError } from '../api';
import { useDialogLightDismiss } from '../dialogDismiss';
import { formatBytes, formatTimestamp, formatTtlOption } from '../format';
import { adminQueryKeys } from '../queryClient';

function generateStrongTempPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  let result = '';
  for (let i = 0; i < bytes.length; i += 1) {
    result += alphabet[bytes[i]! % alphabet.length];
  }
  // Guarantee at least 3 character classes
  return `Cb9!${result}`;
}

export function AdminConsole() {
  const queryClient = useQueryClient();
  const apiRef = useRef<AdminBridgeApi | null>(null);
  if (!apiRef.current) {
    apiRef.current = new AdminBridgeApi();
  }
  const api = apiRef.current;

  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ readonly tone: 'info' | 'warn' | 'danger'; readonly text: string } | null>(null);

  // Admin self password bootstrap / recovery form
  const [adminNewPw, setAdminNewPw] = useState('');
  const [adminDeviceAlias, setAdminDeviceAlias] = useState('管理员设备');
  const [signInAfterRecovery, setSignInAfterRecovery] = useState(true);

  // Create user form
  const [newEmail, setNewEmail] = useState('');
  const [newTempPw, setNewTempPw] = useState('');
  const [newMaxItems, setNewMaxItems] = useState<number>(LIMITS.USER_MAX_ITEMS);
  const [newMaxMiB, setNewMaxMiB] = useState<number>(50);
  const [newDefaultTtl, setNewDefaultTtl] = useState<AllowedTtlSeconds>(DEFAULT_TTL_SECONDS);
  const [newMaxTtl, setNewMaxTtl] = useState<AllowedTtlSeconds>(MAX_TTL_SECONDS);

  // Selected user modals
  const [editingUser, setEditingUser] = useState<AdminUserSummary | null>(null);
  const [editMaxItems, setEditMaxItems] = useState<number>(100);
  const [editMaxMiB, setEditMaxMiB] = useState<number>(50);
  const [editDefaultTtl, setEditDefaultTtl] = useState<AllowedTtlSeconds>(DEFAULT_TTL_SECONDS);
  const [editMaxTtl, setEditMaxTtl] = useState<AllowedTtlSeconds>(MAX_TTL_SECONDS);

  const [resetTarget, setResetTarget] = useState<AdminUserSummary | null>(null);
  const [resetTempPw, setResetTempPw] = useState('');

  const [sessionsTarget, setSessionsTarget] = useState<AdminUserSummary | null>(null);

  const createDialog = useRef<HTMLDialogElement>(null);
  const recoveryDialog = useRef<HTMLDialogElement>(null);
  const editDialogRef = useRef<HTMLDialogElement | null>(null);
  const resetDialogRef = useRef<HTMLDialogElement | null>(null);
  const sessionsDialogRef = useRef<HTMLDialogElement | null>(null);
  const sessionsDialogDismissProps = useDialogLightDismiss(sessionsDialogRef);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2800);
    return () => window.clearTimeout(t);
  }, [toast]);

  const adminSessionQuery = useQuery({
    queryKey: adminQueryKeys.session,
    queryFn: () => api.getSession(),
    staleTime: 60_000,
  });

  const overviewQuery = useQuery({
    queryKey: adminQueryKeys.overview,
    queryFn: () => api.getOverview(),
    staleTime: 30_000,
  });

  const sessionsQuery = useQuery({
    queryKey: adminQueryKeys.userSessions(sessionsTarget?.id ?? ''),
    enabled: Boolean(sessionsTarget),
    queryFn: () => api.getUserSessions(sessionsTarget!.id),
    staleTime: 15_000,
  });

  const adminSession = adminSessionQuery.data ?? null;
  const overview = overviewQuery.data ?? null;
  const sessionsList = sessionsQuery.data?.sessions ?? [];
  const loadingSessions = sessionsQuery.isPending;

  const refreshOverview = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: adminQueryKeys.overview });
  }, [queryClient]);

  const loadAll = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.session }),
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.overview }),
    ]);
  }, [queryClient]);

  const patchUserInOverview = useCallback(
    (updatedUser: AdminUserSummary) => {
      queryClient.setQueryData<AdminOverviewResponse>(adminQueryKeys.overview, (old) => {
        if (!old) return old;
        const users = old.users.map((u) => (u.id === updatedUser.id ? updatedUser : u));
        const activeUsers = users.filter((u) => u.status === 'active').length;
        const disabledUsers = users.length - activeUsers;
        const totalActiveSessions = users.reduce((sum, u) => sum + u.activeSessionCount, 0);
        return {
          ...old,
          users,
          site: {
            ...old.site,
            totalUsers: users.length,
            activeUsers,
            disabledUsers,
            totalActiveSessions,
          },
        };
      });
    },
    [queryClient],
  );

  const handleAdminRecoverySubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setFeedback(null);
    setBusy(true);
    try {
      const res = await api.recoverAdminPassword({
        newPassword: adminNewPw,
        deviceAlias: adminDeviceAlias.trim() || '管理员设备',
        signInToPersonalSpace: signInAfterRecovery,
      });
      if (res.signedIn && adminSession) {
        try {
          localStorage.setItem(ACCOUNT_MARKER, adminSession.admin.id);
        } catch {
          // Storage may be unavailable. Requests still carry the expected user.
        }
      }
      recoveryDialog.current?.close();
      setAdminNewPw('');
      await loadAll();
      setFeedback({
        tone: 'info',
        text: res.signedIn
          ? '管理员密码已更新，旧设备会话已撤销，并已为本机签发个人空间登录态（历史剪贴板已保留）。'
          : '管理员密码已更新，旧设备会话已撤销（历史剪贴板已保留）。',
      });
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text: err instanceof ApiClientError ? err.message : '设置管理员密码失败。',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateUser = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setFeedback(null);
    setBusy(true);
    try {
      const created = await api.createUser({
        email: newEmail.trim(),
        temporaryPassword: newTempPw,
        maxItems: newMaxItems,
        maxBytes: Math.round(newMaxMiB * 1024 * 1024),
        defaultTtlSeconds: newDefaultTtl,
        maxTtlSeconds: newMaxTtl,
      });
      queryClient.setQueryData<AdminOverviewResponse>(adminQueryKeys.overview, (old) => {
        if (!old) return old;
        const users = [...old.users, created.user];
        return {
          ...old,
          users,
          site: {
            ...old.site,
            totalUsers: users.length,
            activeUsers: users.filter((u) => u.status === 'active').length,
            disabledUsers: users.filter((u) => u.status === 'disabled').length,
          },
        };
      });
      setFeedback({
        tone: 'info',
        text: `已创建账号 ${created.user.email}（首次登录必须修改临时密码）。请通过安全渠道交付临时密码，后台不再明文保存。`,
      });
      createDialog.current?.close();
      setNewEmail('');
      setNewTempPw('');
      void refreshOverview();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text: err instanceof ApiClientError ? err.message : '创建用户失败。',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleUserStatus = async (user: AdminUserSummary) => {
    if (busy || user.role === 'super_admin') return;
    if (user.status === 'active' && !window.confirm(`禁用 ${user.email} 并撤销所有登录会话？`)) return;
    setBusy(true);
    setFeedback(null);
    try {
      const nextStatus = user.status === 'active' ? 'disabled' : 'active';
      const updated = await api.updateUser(user.id, { status: nextStatus });
      patchUserInOverview(updated.user);
      void queryClient.invalidateQueries({ queryKey: adminQueryKeys.userSessions(user.id) });
      setToast(nextStatus === 'disabled' ? `已禁用 ${user.email} 并撤销其全部登录会话` : `已重新启用 ${user.email}`);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text: err instanceof ApiClientError ? err.message : '更新账号状态失败。',
      });
    } finally {
      setBusy(false);
    }
  };

  const openEditQuota = (user: AdminUserSummary) => {
    setFeedback(null);
    setEditingUser(user);
    setEditMaxItems(user.maxItems);
    setEditMaxMiB(Math.max(1, Math.round(user.maxBytes / (1024 * 1024))));
    setEditDefaultTtl(user.defaultTtlSeconds);
    setEditMaxTtl(user.maxTtlSeconds);
    editDialogRef.current?.showModal();
  };

  const handleSaveQuota = async (event: FormEvent) => {
    event.preventDefault();
    if (!editingUser || busy) return;
    setBusy(true);
    try {
      const updated = await api.updateUser(editingUser.id, {
        maxItems: editMaxItems,
        maxBytes: Math.round(editMaxMiB * 1024 * 1024),
        defaultTtlSeconds: editDefaultTtl <= editMaxTtl ? editDefaultTtl : editMaxTtl,
        maxTtlSeconds: editMaxTtl,
      });
      patchUserInOverview(updated.user);
      editDialogRef.current?.close();
      setEditingUser(null);
      setToast('已更新用户配额与保留期限');
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text: err instanceof ApiClientError ? err.message : '保存配额失败。',
      });
    } finally {
      setBusy(false);
    }
  };

  const openResetPassword = (user: AdminUserSummary) => {
    setFeedback(null);
    setResetTarget(user);
    setResetTempPw(generateStrongTempPassword());
    resetDialogRef.current?.showModal();
  };

  const handleConfirmResetPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (!resetTarget || busy) return;
    setBusy(true);
    try {
      const res = await api.resetUserPassword(resetTarget.id, {
        temporaryPassword: resetTempPw,
      });
      resetDialogRef.current?.close();
      setFeedback({
        tone: 'info',
        text: `已重置 ${resetTarget.email} 的临时密码（已撤销 ${res.revokedSessionCount} 个活跃会话，原有历史记录已保留，首次登录须改密）。`,
      });
      const resetId = resetTarget.id;
      setResetTarget(null);
      setResetTempPw('');
      await Promise.all([
        refreshOverview(),
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.userSessions(resetId) }),
      ]);
    } catch (err) {
      setFeedback({
        tone: 'danger',
        text: err instanceof ApiClientError ? err.message : '重置密码失败。',
      });
    } finally {
      setBusy(false);
    }
  };

  const prefetchUserSessions = (userId: string) => {
    void queryClient.prefetchQuery({
      queryKey: adminQueryKeys.userSessions(userId),
      queryFn: () => api.getUserSessions(userId),
      staleTime: 15_000,
    });
  };

  const openSessionsModal = (user: AdminUserSummary) => {
    setFeedback(null);
    setSessionsTarget(user);
    sessionsDialogRef.current?.showModal();
  };

  const handleRevokeOneSession = async (sessionId: string) => {
    if (!sessionsTarget || busy || !window.confirm('确认让这台设备下线？')) return;
    setBusy(true);
    try {
      await api.revokeUserSession(sessionsTarget.id, sessionId);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.userSessions(sessionsTarget.id) }),
        refreshOverview(),
      ]);
      setToast('已强制该设备下线');
    } catch (err) {
      setToast(err instanceof ApiClientError ? err.message : '强退失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAllSessions = async (userId: string) => {
    if (busy || !window.confirm(`让 ${sessionsTarget?.email} 的所有设备下线？`)) return;
    setBusy(true);
    try {
      const res = await api.revokeAllUserSessions(userId);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: adminQueryKeys.userSessions(userId) }),
        refreshOverview(),
      ]);
      setToast(`已强制下线 ${res.revokedCount} 个活跃会话`);
    } catch (err) {
      setToast(err instanceof ApiClientError ? err.message : '强退失败');
    } finally {
      setBusy(false);
    }
  };

  if (adminSessionQuery.isPending || overviewQuery.isPending) {
    return (
      <main className="gate-screen">
        <section className="gate-card">
          <h1 className="brand-title">正在验证超级管理员 Cloudflare Access 身份…</h1>
        </section>
      </main>
    );
  }

  const authError = adminSessionQuery.error ?? overviewQuery.error;
  if (authError || !adminSession || !overview) {
    const denyMessage =
      authError instanceof ApiClientError
        ? authError.message
        : '无法验证超级管理员身份，请通过受 Cloudflare Access 保护的 /admin 入口访问。';
    return (
      <main className="gate-screen">
        <section className="gate-card" role="alert">
          <h1 className="brand-title">超级管理员入口受限</h1>
          <div className="banner banner-danger">
            <span>{denyMessage || '仅限通过 Cloudflare Access 认证的唯一超级管理员访问。'}</span>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <a href="/" className="btn">
              返回登录页
            </a>
            <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
              重新验证
            </button>
          </div>
        </section>
      </main>
    );
  }

  const dialogError = feedback?.tone === 'danger' && (
    <div role="alert" className="banner banner-danger">{feedback.text}</div>
  );

  return (
    <div className="app-shell admin">
      <header className="topbar">
        <div className="brand-group">
          <Mark />
          <div>
            <h1 className="brand-title">Clip Bridge</h1>
            <p className="brand-subtitle">管理员后台</p>
          </div>
        </div>

        <div className="account-controls">
          <div className="account-pill">
            <Icon name="shield" />
            <span data-testid="admin-email">{adminSession.admin.email}</span>
          </div>
          <a href="/" className="btn btn-sm">
            个人空间 <Icon name="arrow" />
          </a>
        </div>
      </header>
      <div className="page-heading">
        <h2>全站概览</h2>
        <button className="btn" onClick={() => void loadAll()}><Icon name="sync" />刷新数据</button>
      </div>

      {feedback && (
        <div className={`banner banner-${feedback.tone}`} role="status" data-testid="admin-feedback">
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Site-wide Usage Metrics */}
      <section className="admin-stats-grid" aria-label="全站统计">
        <div className="stat-card">
          <span className="stat-label"><Icon name="user" />用户总数</span>
          <strong className="stat-value" data-testid="stat-total-users">
            {overview.site.totalUsers}
          </strong>
          <span className="stat-sub">
            启用 {overview.site.activeUsers} · 禁用 {overview.site.disabledUsers}
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label"><Icon name="device" />活跃会话</span>
          <strong className="stat-value">{overview.site.totalActiveSessions}</strong>
          <span className="stat-sub">闲置 7 天过期 · 最长 30 天</span>
        </div>
        <div className="stat-card">
          <span className="stat-label"><Icon name="layers" />剪贴板用量</span>
          <strong className="stat-value">{formatBytes(overview.site.totalPayloadBytes)}</strong>
          <span className="stat-sub">
            上限 {formatBytes(overview.site.siteMaxPayloadBytes)} · {overview.site.totalItems} 条记录
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label"><Icon name="shield" />数据库估算体积</span>
          <strong className="stat-value">{formatBytes(overview.site.dbBytes)}</strong>
          <span className="stat-sub">
            350 MB 预警 · 400 MB 停写 ·{' '}
            {overview.site.siteStatus.writesAllowed ? '正常可写' : '已停写保护'}
          </span>
        </div>
      </section>

      <dialog className="app-dialog" ref={recoveryDialog} aria-label="管理员密码"
        onClose={() => setAdminNewPw('')}>
          <h2>管理员密码</h2>
          {dialogError}
          <p className="panel-desc">
            {adminSession.admin.hasPassword
              ? '重置个人空间密码会撤销旧会话，保留历史剪贴板记录。'
              : '首次升级后，请先为超级管理员设置个人登录密码，之后即可在首页用邮箱+密码进入个人剪贴板空间。'}
          </p>
          <form className="auth-form" onSubmit={(e) => void handleAdminRecoverySubmit(e)}>
            <label className="form-field">
              <span className="form-label">设置/重置管理员新密码（至少 12 位）</span>
              <input
                type="password"
                className="form-input"
                data-testid="admin-recovery-password"
                required
                minLength={SESSION_POLICY.PASSWORD_MIN_LENGTH}
                value={adminNewPw}
                onChange={(e) => setAdminNewPw(e.target.value)}
                disabled={busy}
              />
            </label>
            <label className="form-field">
              <span className="form-label">本机设备别名</span>
              <input
                type="text"
                className="form-input"
                value={adminDeviceAlias}
                maxLength={LIMITS.DEVICE_ALIAS_MAX_CHARS}
                onChange={(e) => setAdminDeviceAlias(e.target.value)}
                disabled={busy}
              />
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={signInAfterRecovery}
                onChange={(e) => setSignInAfterRecovery(e.target.checked)}
              />
              <span>保存后在本机登录个人空间</span>
            </label>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="admin-recovery-submit"
              disabled={busy || adminNewPw.length < SESSION_POLICY.PASSWORD_MIN_LENGTH}
            >
              保存管理员密码
            </button>
          </form>
        <button className="btn cancel" onClick={() => recoveryDialog.current?.close()}>取消</button>
      </dialog>

      <dialog className="app-dialog" ref={createDialog} aria-label="添加用户"
        onClose={() => setNewTempPw('')}>
          <h2>添加用户</h2>
          {dialogError}
          <p className="panel-desc">
            首次登录须修改临时密码。请通过私密渠道交付密码。
          </p>
          <form className="auth-form" onSubmit={(e) => void handleCreateUser(e)}>
            <label className="form-field">
              <span className="form-label">用户邮箱</span>
              <input
                type="email"
                className="form-input"
                data-testid="create-user-email"
                required
                placeholder="user@example.com"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                disabled={busy}
              />
            </label>
            <label className="form-field">
              <span className="form-label">临时密码（仅本次可见）</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  className="form-input"
                  data-testid="create-user-password"
                  required
                  minLength={SESSION_POLICY.PASSWORD_MIN_LENGTH}
                  placeholder="至少 12 位强密码"
                  value={newTempPw}
                  onChange={(e) => setNewTempPw(e.target.value)}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setNewTempPw(generateStrongTempPassword())}
                >
                  随机生成
                </button>
              </div>
            </label>
            <div className="form-row-2">
              <label className="form-field">
                <span className="form-label">条数上限</span>
                <input
                  type="number"
                  className="form-input"
                  min={1}
                  max={LIMITS.USER_QUOTA_ITEMS_HARD_CAP}
                  value={newMaxItems}
                  onChange={(e) => setNewMaxItems(Number(e.target.value))}
                />
              </label>
              <label className="form-field">
                <span className="form-label">容量上限 (MiB)</span>
                <input
                  type="number"
                  className="form-input"
                  min={1}
                  max={250}
                  value={newMaxMiB}
                  onChange={(e) => setNewMaxMiB(Number(e.target.value))}
                />
              </label>
            </div>
            <div className="form-row-2">
              <label className="form-field">
                <span className="form-label">默认保留期限</span>
                <select
                  className="form-input"
                  value={newDefaultTtl}
                  onChange={(e) => setNewDefaultTtl(Number(e.target.value) as AllowedTtlSeconds)}
                >
                  {ALLOWED_TTL_SECONDS.filter((t) => t <= newMaxTtl).map((sec) => (
                    <option key={sec} value={sec}>
                      {formatTtlOption(sec)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="form-field">
                <span className="form-label">最长保留期限</span>
                <select
                  className="form-input"
                  value={newMaxTtl}
                  onChange={(e) => {
                    const nextMax = Number(e.target.value) as AllowedTtlSeconds;
                    setNewMaxTtl(nextMax);
                    if (newDefaultTtl > nextMax) setNewDefaultTtl(nextMax);
                  }}
                >
                  {ALLOWED_TTL_SECONDS.map((sec) => (
                    <option key={sec} value={sec}>
                      {formatTtlOption(sec)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="create-user-submit"
              disabled={busy || newEmail.trim() === '' || newTempPw.length < SESSION_POLICY.PASSWORD_MIN_LENGTH}
            >
              创建账号
            </button>
          </form>
        <button className="btn cancel" onClick={() => createDialog.current?.close()}>取消</button>
      </dialog>

      <section className="admin-panel" aria-label="用户管理列表">
        <div className="panel-header-row">
          <h2>用户管理</h2>
          <button className="btn" onClick={() => {
            setFeedback(null);
            recoveryDialog.current?.showModal();
          }}>{adminSession.admin.hasPassword ? '管理员密码' : '设置管理员密码'}</button>
          <button className="btn btn-primary" onClick={() => {
            setFeedback(null);
            createDialog.current?.showModal();
          }}><Icon name="plus" />添加用户</button>
        </div>
        <div className="admin-table-wrap">
          <table className="admin-table" data-testid="admin-users-table">
            <thead>
              <tr>
                <th>账号与角色</th>
                <th>状态</th>
                <th>已用配额</th>
                <th>保留期限</th>
                <th>最近登录 / 在线设备</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {overview.users.map((user) => (
                <tr key={user.id} data-testid={`admin-user-row-${user.email}`}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{user.email}</div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                      <span className={`badge ${user.role === 'super_admin' ? 'badge-local' : 'badge-remote'}`}>
                        {user.role === 'super_admin' ? '超级管理员' : '普通用户'}
                      </span>
                      {user.mustChangePassword && <span className="badge badge-kind">首次须改密</span>}
                      {!user.hasPassword && <span className="badge badge-kind">未设密码</span>}
                    </div>
                  </td>
                  <td>
                    <span className={`badge ${user.status === 'active' ? 'badge-local' : 'badge-danger-soft'}`}>
                      {user.status === 'active' ? '已启用' : '已禁用'}
                    </span>
                  </td>
                  <td>
                    <div>
                      {user.itemCount} / {user.maxItems} 条
                    </div>
                    <div className="table-sub">
                      {formatBytes(user.totalBytes)} / {formatBytes(user.maxBytes)}
                    </div>
                  </td>
                  <td>
                    <div>默认 {formatTtlOption(user.defaultTtlSeconds)}</div>
                    <div className="table-sub">最长 {formatTtlOption(user.maxTtlSeconds)}</div>
                  </td>
                  <td>
                    <div>{user.lastLoginAt ? formatTimestamp(user.lastLoginAt) : '从未登录'}</div>
                    <div className="table-sub">在线设备：{user.activeSessionCount} 台</div>
                  </td>
                  <td>
                    <div className="admin-row-actions">
                      <button type="button" className="btn btn-sm" onClick={() => openEditQuota(user)}>
                        配额与留存
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onPointerEnter={() => prefetchUserSessions(user.id)}
                        onFocus={() => prefetchUserSessions(user.id)}
                        onClick={() => openSessionsModal(user)}
                      >
                        设备会话
                      </button>
                      {user.role !== 'super_admin' && (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => openResetPassword(user)}
                          >
                            重置密码
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${user.status === 'active' ? 'btn-danger' : ''}`}
                            onClick={() => void handleToggleUserStatus(user)}
                          >
                            {user.status === 'active' ? '禁用' : '启用'}
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <p className="security-note"><Icon name="shield" /> Cloudflare Access 已验证 · 管理员无法查看其他用户的剪贴板内容</p>

      {/* Edit Quota & Retention Dialog */}
      <dialog ref={editDialogRef} className="app-dialog" aria-labelledby="edit-quota-title">
        {dialogError}
        <h2 id="edit-quota-title" style={{ margin: '0 0 8px', fontSize: 16 }}>
          调整配额与保留期限：{editingUser?.email}
        </h2>
        <form className="auth-form" onSubmit={(e) => void handleSaveQuota(e)}>
          <label className="form-field">
            <span className="form-label">最大记录条数</span>
            <input
              type="number"
              className="form-input"
              min={1}
              max={LIMITS.USER_QUOTA_ITEMS_HARD_CAP}
              value={editMaxItems}
              onChange={(e) => setEditMaxItems(Number(e.target.value))}
            />
          </label>
          <label className="form-field">
            <span className="form-label">最大空间容量 (MiB)</span>
            <input
              type="number"
              className="form-input"
              min={1}
              max={250}
              value={editMaxMiB}
              onChange={(e) => setEditMaxMiB(Number(e.target.value))}
            />
          </label>
          <label className="form-field">
            <span className="form-label">最长保留期限</span>
            <select
              className="form-input"
              value={editMaxTtl}
              onChange={(e) => {
                const nextMax = Number(e.target.value) as AllowedTtlSeconds;
                setEditMaxTtl(nextMax);
                if (editDefaultTtl > nextMax) setEditDefaultTtl(nextMax);
              }}
            >
              {ALLOWED_TTL_SECONDS.map((sec) => (
                <option key={sec} value={sec}>
                  {formatTtlOption(sec)}
                </option>
              ))}
            </select>
          </label>
          <label className="form-field">
            <span className="form-label">默认保留期限</span>
            <select
              className="form-input"
              value={editDefaultTtl}
              onChange={(e) => setEditDefaultTtl(Number(e.target.value) as AllowedTtlSeconds)}
            >
              {ALLOWED_TTL_SECONDS.filter((sec) => sec <= editMaxTtl).map((sec) => (
                <option key={sec} value={sec}>
                  {formatTtlOption(sec)}
                </option>
              ))}
            </select>
          </label>
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => editDialogRef.current?.close()}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              保存设置
            </button>
          </div>
        </form>
      </dialog>

      {/* Reset Ordinary User Password Dialog */}
      <dialog ref={resetDialogRef} className="app-dialog" aria-labelledby="reset-pw-title">
        {dialogError}
        <h2 id="reset-pw-title" style={{ margin: '0 0 8px', fontSize: 16 }}>
          重置用户密码：{resetTarget?.email}
        </h2>
        <div className="banner banner-info" style={{ marginBottom: 12 }}>
          <span>
            重置密码会立即撤销该用户的全部活跃会话、强制其下次登录后修改密码，并<strong>保留该用户原有剪贴板历史记录</strong>。请通过私密渠道交付临时密码并提醒尽快修改。
          </span>
        </div>
        <form className="auth-form" onSubmit={(e) => void handleConfirmResetPassword(e)}>
          <label className="form-field">
            <span className="form-label">新的临时密码（至少 12 位）</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="text"
                className="form-input"
                data-testid="reset-temp-password"
                required
                minLength={SESSION_POLICY.PASSWORD_MIN_LENGTH}
                value={resetTempPw}
                onChange={(e) => setResetTempPw(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setResetTempPw(generateStrongTempPassword())}
              >
                换一个
              </button>
            </div>
          </label>
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={() => resetDialogRef.current?.close()}>
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="reset-pw-confirm-btn"
              disabled={busy || resetTempPw.length < SESSION_POLICY.PASSWORD_MIN_LENGTH}
            >
              确认重置密码
            </button>
          </div>
        </form>
      </dialog>

      {/* User Device Sessions Dialog */}
      <dialog
        ref={sessionsDialogRef}
        className="app-dialog sessions-dialog"
        aria-labelledby="sessions-title"
        onClose={() => setSessionsTarget(null)}
        {...sessionsDialogDismissProps}
      >
        {dialogError}
        <div className="panel-header-row" style={{ marginBottom: 12 }}>
          <h2 id="sessions-title" style={{ margin: 0, fontSize: 16 }}>
            设备会话：{sessionsTarget?.email}
          </h2>
          {sessionsTarget && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy}
              onClick={() => void handleRevokeAllSessions(sessionsTarget.id)}
            >
              强制全部下线
            </button>
          )}
          <button
            type="button"
            className="btn dialog-close-btn"
            aria-label="关闭设备会话弹窗"
            onClick={() => sessionsDialogRef.current?.close()}
          >
            <Icon name="close" />
          </button>
        </div>

        {toast && <div className="banner banner-info" role="status">{toast}</div>}
        {loadingSessions ? (
          <div className="detail-skeleton-lines" role="status" aria-busy="true" style={{ paddingBlock: 12 }}>
            <span className="sr-only">正在加载设备会话…</span>
            <span className="skeleton-bar" style={{ width: '76%' }} />
            <span className="skeleton-bar" style={{ width: '92%' }} />
            <span className="skeleton-bar" style={{ width: '64%' }} />
          </div>
        ) : sessionsQuery.isError ? (
          <div className="banner banner-danger" role="alert">
            <span>
              {sessionsQuery.error instanceof ApiClientError
                ? sessionsQuery.error.message
                : '获取会话列表失败。'}
            </span>
          </div>
        ) : sessionsList.length === 0 ? (
          <p style={{ color: 'var(--ink-muted)' }}>暂无会话记录。</p>
        ) : (
          <div className="sessions-list">
            {sessionsList.map((s) => (
              <div key={s.id} className="session-item">
                <div>
                  <div style={{ fontWeight: 600 }}>
                    {s.deviceLabel}{' '}
                    <span className={`badge ${s.isActive ? 'badge-local' : 'badge-kind'}`}>
                      {s.isActive ? '在线' : s.revokedAt ? '已撤销' : '已过期'}
                    </span>
                  </div>
                  <div className="table-sub">
                    {s.userAgent} · 登录于 {formatTimestamp(s.createdAt)} · 最近活跃{' '}
                    {formatTimestamp(s.lastActiveAt)}
                  </div>
                  <div className="table-sub">
                    空闲过期 {formatTimestamp(s.idleExpiresAt)} · 最长截止{' '}
                    {formatTimestamp(s.absoluteExpiresAt)}
                  </div>
                </div>
                {s.isActive && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => void handleRevokeOneSession(s.id)}
                  >
                    强退
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => sessionsDialogRef.current?.close()}>
            关闭
          </button>
        </div>
      </dialog>

      {toast && (
        <div className="toast-pill" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
