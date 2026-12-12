'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useAuth } from '@/lib/auth-context';
import { roles, connectors } from '@/lib/api';
import { roleToolOptions, type RoleToolOption } from '@/lib/role-tool-options';
import { MemberRoleAssignments } from '@/components/member-role-assignments';
import { AppShell } from '@/components/app-shell';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

interface RoleItem {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  _count: { users: number; toolAccess: number };
}

type ToolItem = RoleToolOption;

export default function AdminRolesPage() {
  const { token, user: currentUser } = useAuth();
  const t = useTranslations('settingsRoles');
  const ta = useTranslations('adminPages');
  const [roleList, setRoleList] = useState<RoleItem[]>([]);
  const [allTools, setAllTools] = useState<ToolItem[]>([]);
  // The tool list could not be loaded: the picker says so instead of "no tools".
  const [toolsLoadFailed, setToolsLoadFailed] = useState(false);
  // Bumped on every reload so the member table refetches with the roles.
  const [reloadKey, setReloadKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');

  // Create role
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');

  // Edit role
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');

  // Tool access
  const [managingToolsForRole, setManagingToolsForRole] = useState<string | null>(null);
  const [selectedToolIds, setSelectedToolIds] = useState<string[]>([]);
  const [savingTools, setSavingTools] = useState(false);

  const loadData = async () => {
    if (!token) return;
    try {
      const [roleResult, connectorResult] = await Promise.allSettled([
        roles.list(token),
        connectors.list(token),
      ]);
      if (roleResult.status === 'rejected') throw roleResult.reason;
      setRoleList(roleResult.value);
      setReloadKey((k) => k + 1);

      // The connector list already carries each connector's tools: one request,
      // not one per connector (that hit the API's rate limit on big workspaces).
      // If it fails, the roles still show and the tool panel says so.
      if (connectorResult.status === 'fulfilled') {
        setAllTools(roleToolOptions(connectorResult.value));
        setToolsLoadFailed(false);
      } else {
        setToolsLoadFailed(true);
        const reason = connectorResult.reason as { message?: string } | undefined;
        setMsg(t('error', { message: reason?.message ?? String(connectorResult.reason) }));
      }
    } catch (err: any) {
      setMsg(t('error', { message: err.message }));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [token]);

  const handleCreate = async () => {
    if (!token || !newName.trim()) return;
    try {
      await roles.create({ name: newName.trim(), description: newDesc.trim() || undefined }, token);
      setNewName('');
      setNewDesc('');
      setShowCreate(false);
      setMsg(t('created'));
      loadData();
    } catch (err: any) {
      setMsg(t('error', { message: err.message }));
    }
  };

  const handleUpdate = async (id: string) => {
    if (!token) return;
    try {
      await roles.update(id, { name: editName, description: editDesc || undefined }, token);
      setEditingId(null);
      setMsg(t('updated'));
      loadData();
    } catch (err: any) {
      setMsg(t('error', { message: err.message }));
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (!token || !confirm(t('confirmDelete', { name }))) return;
    try {
      await roles.delete(id, token);
      setMsg(t('deleted'));
      loadData();
    } catch (err: any) {
      setMsg(t('error', { message: err.message }));
    }
  };

  const handleManageTools = async (roleId: string) => {
    if (!token) return;
    setManagingToolsForRole(roleId);
    try {
      const access = await roles.getToolAccess(roleId, token);
      setSelectedToolIds(access.map((a: any) => a.tool.id));
    } catch (err: any) {
      setMsg(t('error', { message: err.message }));
    }
  };

  const handleSaveToolAccess = async () => {
    if (!token || !managingToolsForRole) return;
    setSavingTools(true);
    try {
      await roles.setToolAccess(managingToolsForRole, selectedToolIds, token);
      setManagingToolsForRole(null);
      setMsg(t('toolAccessUpdated'));
      loadData();
    } catch (err: any) {
      setMsg(t('error', { message: err.message }));
    } finally {
      setSavingTools(false);
    }
  };

  const toggleToolId = (toolId: string) => {
    setSelectedToolIds((prev) =>
      prev.includes(toolId) ? prev.filter((id) => id !== toolId) : [...prev, toolId],
    );
  };

  if (currentUser?.role !== 'ADMIN') {
    return (
      <div className="min-h-screen bg-[var(--bg)] flex items-center justify-center">
        <div className="text-center">
          <h2 className="text-xl font-bold mb-2 text-[var(--text)]">{t('accessDenied.title')}</h2>
          <p className="text-[var(--text-3)] mb-4">{t('accessDenied.body')}</p>
          <Link href="/" className="text-[var(--brand)] hover:underline">{ta('backToDashboard')}</Link>
        </div>
      </div>
    );
  }

  const inputClass =
    'w-full max-w-sm h-9 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13px] text-[var(--text)] placeholder:text-[var(--text-3)]';

  return (
    <AppShell
      title={ta('roles.title')}
    >
      <div className="space-y-6">
        {msg && (
          <div
            className="rounded-[9px] border px-3 py-2.5 text-[13px]"
            style={{ background: 'var(--t-info-bg)', color: 'var(--t-info-fg)', borderColor: 'var(--border)' }}
          >
            {msg}
            <button onClick={() => setMsg('')} className="ml-2 underline">{t('dismiss')}</button>
          </div>
        )}

        {loading ? (
          <p className="text-center text-[var(--text-3)] py-16">{t('loading')}</p>
        ) : (
          <>
            {/* Roles Section */}
            <Card className="p-6">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="text-[15px] font-semibold text-[var(--text)]">{t('title')}</h3>
                  <p className="text-xs text-[var(--text-3)] mt-1">
                    {t('intro')}
                  </p>
                </div>
                <Button
                  variant={showCreate ? 'secondary' : 'primary'}
                  size="sm"
                  onClick={() => setShowCreate(!showCreate)}
                >
                  {showCreate ? t('cancel') : t('createRole')}
                </Button>
              </div>

              {/* Create Role Form */}
              {showCreate && (
                <div className="rounded-[9px] border border-[var(--border)] bg-[var(--surface-2)] p-4 mb-4 space-y-3">
                  <div>
                    <label className="block text-sm font-medium mb-1 text-[var(--text-2)]">{t('form.name')}</label>
                    <input
                      type="text"
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder={t('form.namePlaceholder')}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1 text-[var(--text-2)]">{t('form.description')}</label>
                    <input
                      type="text"
                      value={newDesc}
                      onChange={(e) => setNewDesc(e.target.value)}
                      placeholder={t('form.descriptionPlaceholder')}
                      className={inputClass}
                    />
                  </div>
                  <Button onClick={handleCreate} disabled={!newName.trim()}>
                    {t('form.create')}
                  </Button>
                </div>
              )}

              {/* Role List */}
              {roleList.length === 0 ? (
                <p className="text-sm text-[var(--text-3)] text-center py-4">
                  {t('empty')}
                </p>
              ) : (
                <div className="space-y-3">
                  {roleList.map((role) => (
                    <div key={role.id} className="rounded-[9px] border border-[var(--border)] p-4">
                      {editingId === role.id ? (
                        <div className="space-y-3">
                          <input
                            type="text"
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                            className={inputClass}
                          />
                          <input
                            type="text"
                            value={editDesc}
                            onChange={(e) => setEditDesc(e.target.value)}
                            placeholder={t('form.description')}
                            className={inputClass}
                          />
                          <div className="flex gap-2">
                            <Button size="sm" onClick={() => handleUpdate(role.id)}>{t('save')}</Button>
                            <Button variant="secondary" size="sm" onClick={() => setEditingId(null)}>{t('cancel')}</Button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between">
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-sm text-[var(--text)]">{role.name}</span>
                              {role.isSystem && (
                                <Badge tone="neutral">{t('system')}</Badge>
                              )}
                            </div>
                            {role.description && (
                              <p className="text-xs text-[var(--text-3)] mt-0.5">{role.description}</p>
                            )}
                            <div className="flex gap-4 mt-1 text-xs text-[var(--text-3)]">
                              <span>{t('userCount', { count: role._count.users })}</span>
                              <span>{t('toolCount', { count: role._count.toolAccess })}</span>
                            </div>
                          </div>
                          <div className="flex gap-2">
                            <Button
                              variant="outlineBrand"
                              size="sm"
                              onClick={() => handleManageTools(role.id)}
                            >
                              {t('manageTools')}
                            </Button>
                            {!role.isSystem && (
                              <>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => { setEditingId(role.id); setEditName(role.name); setEditDesc(role.description || ''); }}
                                >
                                  {t('edit')}
                                </Button>
                                <Button
                                  variant="danger"
                                  size="sm"
                                  onClick={() => handleDelete(role.id, role.name)}
                                >
                                  {t('delete')}
                                </Button>
                              </>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Tool Access Manager */}
                      {managingToolsForRole === role.id && (
                        <div className="mt-4 pt-4 border-t border-[var(--border)]">
                          <h4 className="text-sm font-medium mb-2 text-[var(--text)]">
                            {t('access.title')}
                          </h4>
                          <p className="text-xs text-[var(--text-3)] mb-3">
                            {t('access.body')}
                          </p>
                          {toolsLoadFailed ? (
                            <p className="text-xs text-[var(--danger)]" role="alert" data-testid="tools-load-failed">
                              {t('access.loadFailed')}
                            </p>
                          ) : allTools.length === 0 ? (
                            <p className="text-xs text-[var(--text-3)]">{t('access.noTools')}</p>
                          ) : (
                            <>
                              <div className="flex gap-2 mb-3">
                                <button
                                  onClick={() => setSelectedToolIds(allTools.map((x) => x.id))}
                                  className="text-xs text-[var(--brand)] hover:underline"
                                >
                                  {ta('roles.selectAll')}
                                </button>
                                <button
                                  onClick={() => setSelectedToolIds([])}
                                  className="text-xs text-[var(--brand)] hover:underline"
                                >
                                  {t('access.deselectAll')}
                                </button>
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-60 overflow-auto">
                                {allTools.map((tool) => (
                                  <label key={tool.id} className="flex items-center gap-2 text-sm cursor-pointer p-1.5 rounded-[9px] hover:bg-[var(--surface-2)]">
                                    <input
                                      type="checkbox"
                                      checked={selectedToolIds.includes(tool.id)}
                                      onChange={() => toggleToolId(tool.id)}
                                    />
                                    <div className="min-w-0">
                                      <span className="font-mono text-xs text-[var(--text)]">{tool.name}</span>
                                      <span className="text-[10px] text-[var(--text-3)] ml-1">({tool.connectorName})</span>
                                    </div>
                                  </label>
                                ))}
                              </div>
                            </>
                          )}
                          <div className="flex gap-2 mt-3">
                            <Button
                              size="sm"
                              onClick={handleSaveToolAccess}
                              disabled={savingTools || toolsLoadFailed}
                            >
                              {savingTools ? t('access.saving') : t('access.save', { count: selectedToolIds.length })}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setManagingToolsForRole(null)}
                            >
                              {t('cancel')}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </Card>

            {/* User MCP Role Assignment */}
            <Card className="p-6">
              <div className="mb-4">
                <h3 className="text-[15px] font-semibold text-[var(--text)]">{t('assign.title')}</h3>
                <p className="text-xs text-[var(--text-3)] mt-1">
                  {t('assign.intro')}
                </p>
                <p className="text-xs text-[var(--text-3)] mt-1">
                  {t('assign.unionHint')}
                </p>
              </div>

              <MemberRoleAssignments token={token} roleList={roleList} reloadKey={reloadKey} onMessage={setMsg} />
            </Card>
          </>
        )}
      </div>
    </AppShell>
  );
}
