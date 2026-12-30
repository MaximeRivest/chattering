'use strict';
// Modular HTTP API routes for Standardized Cloud Project Environments
// (design/121). Zero `fs` and zero `child_process` touches.

const path = require('node:path');

const MAX_BODY_BYTES = 256 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function userIdOf(identity) {
  if (identity && identity.user && identity.user.id) return String(identity.user.id);
  return 'owner';
}

function createProjectEnvRoutes({
  manager,
  vault,
  isOwnerTier = () => false,
  isProjectOwner = () => false,
  canAccessProject = () => true,
  resolveProjectTarget = ({ project, projectPath }) => ({ projectId: project || (projectPath ? path.basename(projectPath) : ''), projectPath: projectPath || '' }),
  accountNameOf = () => '',
  executorForIdentity = () => null,
  executorForWorkspace = () => null,
  onAudit = () => {},
} = {}) {
  if (!manager) throw new Error('createProjectEnvRoutes requires manager.');

  function canManageSecrets(identity, projectId, projectPath) {
    if (isOwnerTier(identity)) return true;
    try {
      return Boolean(isProjectOwner(identity, projectId, projectPath));
    } catch {
      return false;
    }
  }

  function assertProjectAccess(identity, projectId, projectPath, right = 'see') {
    if (isOwnerTier(identity)) return;
    let allowed = false;
    try {
      allowed = Boolean(canAccessProject(identity, projectId, projectPath, right));
    } catch (err) {
      throw Object.assign(new Error((err && err.message) || 'You do not have access to this project.'), { status: (err && err.status) || 403 });
    }
    if (!allowed) {
      throw Object.assign(
        new Error(right === 'act'
          ? 'You do not have write access to this project.'
          : 'You do not have access to this project.'),
        { status: 403 }
      );
    }
  }

  function assertWorkspaceControl(identity, ws, action = 'manage') {
    if (!ws) throw Object.assign(new Error('Workspace not found.'), { status: 404 });
    if (isOwnerTier(identity)) return;
    const uid = userIdOf(identity);
    if (ws.ownerId && ws.ownerId === uid) {
      assertProjectAccess(identity, ws.projectId, ws.projectPath, 'see');
      return;
    }
    throw Object.assign(
      new Error(`Only the workspace owner or an administrator can ${action} this workspace.`),
      { status: 403 }
    );
  }

  function resolveProjectFromInputs(identity, { project = '', projectId = '', path: reqPath = '', projectPath = '' } = {}) {
    const rawProject = String(projectId || project || '').trim();
    const rawPath = String(projectPath || reqPath || '').trim();
    const resolved = resolveProjectTarget({
      identity,
      project: rawProject,
      projectPath: rawPath,
    });
    const finalId = String((resolved && resolved.projectId) || rawProject || (rawPath ? path.basename(rawPath) : '')).trim();
    const finalPath = String((resolved && resolved.projectPath) || rawPath || '').trim();
    if (!finalId && !finalPath) {
      throw Object.assign(new Error('Provide project or projectPath.'), { status: 400 });
    }
    return { projectId: finalId, projectPath: finalPath };
  }

  function canSeeWorkspace(identity, ws) {
    if (!ws) return false;
    if (isOwnerTier(identity)) return true;
    try {
      return Boolean(canAccessProject(identity, ws.projectId, ws.projectPath, 'see'));
    } catch {
      return false;
    }
  }

  async function handleRequest(req, res, u, identity) {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = u.pathname;
    const uid = userIdOf(identity);
    const ownerTier = Boolean(isOwnerTier(identity));

    try {
      // GET /api/project-envs/drivers
      if (method === 'GET' && pathname === '/api/project-envs/drivers') {
        const executor = executorForIdentity(identity, {});
        const cacheKey = accountNameOf(identity) || 'local';
        const refresh = u.searchParams.get('refresh') === '1';
        const drivers = await manager.probeDrivers({ executor, cacheKey, refresh });
        return sendJson(res, 200, { drivers });
      }

      // GET /api/project-envs  (overview: visible workspaces + drivers)
      if (method === 'GET' && pathname === '/api/project-envs') {
        const filterProject = u.searchParams.get('project') || u.searchParams.get('projectId') || null;
        const includeDestroyed = u.searchParams.get('includeDestroyed') === '1';
        const all = manager.listWorkspaces({ projectId: filterProject, includeDestroyed });
        const visible = all.filter(ws => canSeeWorkspace(identity, ws)).map(ws => ({
          ...manager.toPublicWorkspace(ws),
          canControl: ownerTier || ws.ownerId === uid,
        }));
        const executor = executorForIdentity(identity, { project: filterProject || null });
        const cacheKey = accountNameOf(identity) || 'local';
        const refresh = u.searchParams.get('refresh') === '1';
        const drivers = await manager.probeDrivers({ executor, cacheKey, refresh });
        return sendJson(res, 200, { workspaces: visible, drivers });
      }

      // GET|POST /api/project-envs/inspect
      if ((method === 'GET' || method === 'POST') && pathname === '/api/project-envs/inspect') {
        const input = method === 'POST'
          ? await readJsonBody(req)
          : {
              project: u.searchParams.get('project') || u.searchParams.get('projectId') || '',
              path: u.searchParams.get('path') || u.searchParams.get('projectPath') || '',
            };
        const { projectId, projectPath } = resolveProjectFromInputs(identity, input);
        if (!projectPath) {
          return sendJson(res, 404, { error: `Could not resolve folder path for project "${projectId}".` });
        }
        assertProjectAccess(identity, projectId, projectPath, 'see');
        const executor = executorForIdentity(identity, { project: projectId, projectPath });
        const cacheKey = accountNameOf(identity) || 'local';
        const refresh = u.searchParams.get('refresh') === '1';
        const report = await manager.inspectProject({ projectId, projectPath, executor, cacheKey, refresh });
        const filteredWorkspaces = (report.workspaces || [])
          .filter(ws => canSeeWorkspace(identity, ws))
          .map(ws => ({ ...ws, canControl: ownerTier || ws.ownerId === uid }));
        return sendJson(res, 200, {
          ...report,
          workspaces: filteredWorkspaces,
          canManageSecrets: canManageSecrets(identity, projectId, projectPath),
          canApprovePrivileges: ownerTier,
        });
      }

      // POST /api/project-envs/approve-privileges  (owner/admin ONLY)
      if (method === 'POST' && pathname === '/api/project-envs/approve-privileges') {
        if (!ownerTier) {
          return sendJson(res, 403, { error: 'Only administrators can approve privileged environment options.' });
        }
        const body = await readJsonBody(req);
        const { projectId } = resolveProjectFromInputs(identity, body);
        const approval = manager.approvePrivileges({
          projectId,
          fingerprint: String(body.fingerprint || '').trim(),
          flags: Array.isArray(body.flags) ? body.flags : [],
          approvedBy: uid,
        });
        try {
          onAudit({
            action: 'project_env.privileges_approved',
            actor: identity && identity.user,
            targetType: 'project',
            targetId: projectId,
            ok: true,
            detail: { fingerprint: approval.fingerprint, flags: approval.approvedFlags },
          });
        } catch {}
        return sendJson(res, 200, { approval });
      }

      // POST /api/project-envs/revoke-privileges  (owner/admin ONLY)
      if (method === 'POST' && pathname === '/api/project-envs/revoke-privileges') {
        if (!ownerTier) {
          return sendJson(res, 403, { error: 'Only administrators can revoke privileged environment approvals.' });
        }
        const body = await readJsonBody(req);
        const { projectId } = resolveProjectFromInputs(identity, body);
        const result = manager.revokePrivileges({
          projectId,
          fingerprint: String(body.fingerprint || '').trim(),
        });
        try {
          onAudit({
            action: 'project_env.privileges_revoked',
            actor: identity && identity.user,
            targetType: 'project',
            targetId: projectId,
            ok: true,
            detail: { fingerprint: String(body.fingerprint || '').trim(), revoked: !!result.revoked },
          });
        } catch {}
        return sendJson(res, 200, result);
      }

      // GET|POST|PUT|DELETE /api/project-envs/secrets
      if (pathname === '/api/project-envs/secrets' || pathname === '/api/project-envs/secrets/delete') {
        if (!vault) {
          return sendJson(res, 501, { error: 'Project dev secrets vault is not configured on this Hub.' });
        }
        if (method === 'GET' && pathname === '/api/project-envs/secrets') {
          const { projectId, projectPath } = resolveProjectFromInputs(identity, {
            project: u.searchParams.get('project') || u.searchParams.get('projectId') || '',
            path: u.searchParams.get('path') || u.searchParams.get('projectPath') || '',
          });
          assertProjectAccess(identity, projectId, projectPath, 'see');
          // Write-only: NEVER return plaintext values!
          return sendJson(res, 200, {
            projectId,
            secrets: vault.list(projectId),
            canManageSecrets: canManageSecrets(identity, projectId, projectPath),
          });
        }

        const body = await readJsonBody(req);
        const { projectId, projectPath } = resolveProjectFromInputs(identity, body);
        assertProjectAccess(identity, projectId, projectPath, 'see');
        if (!canManageSecrets(identity, projectId, projectPath)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can manage project dev secrets.' });
        }

        if (method === 'DELETE' || pathname === '/api/project-envs/secrets/delete') {
          const name = String(body.name || u.searchParams.get('name') || '').trim();
          const result = vault.remove(projectId, name);
          try {
            onAudit({
              action: 'project_env.secret_deleted',
              actor: identity && identity.user,
              targetType: 'project',
              targetId: projectId,
              ok: true,
              detail: { secretName: name, removed: !!result.removed },
            });
          } catch {}
          return sendJson(res, 200, { projectId, ...result, secrets: vault.list(projectId) });
        }

        if (method === 'POST' || method === 'PUT') {
          if (Array.isArray(body.secrets) || (body.secrets && typeof body.secrets === 'object')) {
            const saved = vault.setMany(projectId, body.secrets, { updatedBy: uid });
            const names = Array.isArray(saved) ? saved.map(s => s && s.name).filter(Boolean) : [];
            try {
              onAudit({
                action: 'project_env.secret_updated',
                actor: identity && identity.user,
                targetType: 'project',
                targetId: projectId,
                ok: true,
                detail: { secretNames: names, secretCount: names.length },
              });
            } catch {}
            return sendJson(res, 200, { projectId, saved, secrets: vault.list(projectId) });
          }
          const saved = vault.set(projectId, body.name, body.value, { updatedBy: uid });
          try {
            onAudit({
              action: 'project_env.secret_updated',
              actor: identity && identity.user,
              targetType: 'project',
              targetId: projectId,
              ok: true,
              detail: { secretName: saved && saved.name ? saved.name : String(body.name || '') },
            });
          } catch {}
          return sendJson(res, 200, { projectId, secret: saved, secrets: vault.list(projectId) });
        }
      }

      // GET /api/project-envs/workspaces
      if (method === 'GET' && pathname === '/api/project-envs/workspaces') {
        const filterProject = u.searchParams.get('project') || u.searchParams.get('projectId') || null;
        const includeDestroyed = u.searchParams.get('includeDestroyed') === '1';
        const mineOnly = u.searchParams.get('mine') === '1';
        const all = manager.listWorkspaces({
          projectId: filterProject,
          ownerId: mineOnly ? uid : null,
          includeDestroyed,
        });
        const visible = all.filter(ws => canSeeWorkspace(identity, ws)).map(ws => ({
          ...manager.toPublicWorkspace(ws),
          canControl: ownerTier || ws.ownerId === uid,
        }));
        return sendJson(res, 200, { workspaces: visible });
      }

      // POST /api/project-envs/workspaces
      if (method === 'POST' && pathname === '/api/project-envs/workspaces') {
        const body = await readJsonBody(req);
        const { projectId, projectPath } = resolveProjectFromInputs(identity, body);
        if (!projectPath) {
          return sendJson(res, 404, { error: `Could not resolve folder path for project "${projectId}".` });
        }
        assertProjectAccess(identity, projectId, projectPath, 'act');
        const executor = executorForIdentity(identity, { project: projectId, projectPath });
        const ws = await manager.createWorkspace({
          projectId,
          projectPath,
          name: body.name || '',
          ownerId: uid,
          ownerAccount: accountNameOf(identity) || '',
          driver: body.driver || 'auto',
          baseCommit: body.baseCommit || null,
          idleTimeoutMinutes: body.idleTimeoutMinutes,
          executor,
        });
        return sendJson(res, 201, {
          workspace: { ...manager.toPublicWorkspace(ws), canControl: true },
          executionTarget: {
            kind: 'project-env',
            envId: ws.envId,
            workspaceId: ws.id,
            projectPath: ws.projectPath,
          },
        });
      }

      // Single workspace routes: /api/project-envs/workspaces/:id[/:action]
      const m = /^\/api\/project-envs\/workspaces\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
      if (m) {
        const wsId = decodeURIComponent(m[1]);
        const action = m[2] || '';
        const ws = manager.getWorkspace(wsId);
        if (!ws) return sendJson(res, 404, { error: 'Workspace not found.' });
        if (!canSeeWorkspace(identity, ws)) {
          return sendJson(res, 403, { error: 'You do not have access to this workspace.' });
        }

        if (!action && method === 'GET') {
          return sendJson(res, 200, {
            workspace: { ...manager.toPublicWorkspace(ws), canControl: ownerTier || ws.ownerId === uid },
            events: manager.listLifecycleEvents(ws.id, 30),
          });
        }

        if (action === 'logs' && method === 'GET') {
          assertWorkspaceControl(identity, ws, 'view logs for');
          const tail = u.searchParams.get('tail') ? Number(u.searchParams.get('tail')) : 200;
          const executor = executorForIdentity(identity, { project: ws.projectId, projectPath: ws.projectPath })
            || executorForWorkspace(ws);
          const logs = await manager.getWorkspaceLogs(ws.id, { tail, executor });
          return sendJson(res, 200, logs);
        }

        if (action === 'fork' && method === 'POST') {
          // Teammate handoff/forking: any member who can act on the project may fork
          // another teammate's workspace into their own clean isolated workspace!
          assertProjectAccess(identity, ws.projectId, ws.projectPath, 'act');
          const body = await readJsonBody(req);
          const targetExecutor = executorForIdentity(identity, { project: ws.projectId, projectPath: ws.projectPath });
          const sourceExecutor = executorForWorkspace(ws) || targetExecutor;
          const result = await manager.forkWorkspace(ws.id, {
            ownerId: uid,
            ownerAccount: accountNameOf(identity) || '',
            name: body.name || '',
            driver: body.driver || null,
            executor: targetExecutor,
            sourceExecutor,
          });
          return sendJson(res, 201, {
            workspace: { ...manager.toPublicWorkspace(result.workspace), canControl: true },
            snapshot: result.snapshot,
            executionTarget: {
              kind: 'project-env',
              envId: result.workspace.envId,
              workspaceId: result.workspace.id,
              projectPath: result.workspace.projectPath,
            },
          });
        }

        if (action === 'wake' && method === 'POST') {
          assertWorkspaceControl(identity, ws, 'wake');
          const executor = executorForIdentity(identity, { project: ws.projectId, projectPath: ws.projectPath });
          const updated = await manager.wakeWorkspace(ws.id, { actorId: uid, reason: 'api-wake', executor });
          return sendJson(res, 200, {
            workspace: { ...manager.toPublicWorkspace(updated), canControl: true },
          });
        }

        if (action === 'sleep' && method === 'POST') {
          assertWorkspaceControl(identity, ws, 'sleep');
          const executor = executorForIdentity(identity, { project: ws.projectId, projectPath: ws.projectPath });
          const updated = await manager.sleepWorkspace(ws.id, { actorId: uid, reason: 'api-sleep', executor });
          return sendJson(res, 200, {
            workspace: { ...manager.toPublicWorkspace(updated), canControl: true },
          });
        }

        if ((action === 'destroy' && method === 'POST') || (!action && method === 'DELETE')) {
          assertWorkspaceControl(identity, ws, 'destroy');
          const executor = executorForIdentity(identity, { project: ws.projectId, projectPath: ws.projectPath });
          const updated = await manager.destroyWorkspace(ws.id, { actorId: uid, reason: 'api-destroy', executor });
          return sendJson(res, 200, {
            workspace: { ...manager.toPublicWorkspace(updated), canControl: true },
            ok: true,
          });
        }

        if (action === 'exec' && method === 'POST') {
          assertWorkspaceControl(identity, ws, 'run commands in');
          const body = await readJsonBody(req);
          if (!body.command || (typeof body.command !== 'string' && !Array.isArray(body.command))) {
            return sendJson(res, 400, { error: 'command (string or argv array) is required.' });
          }
          const executor = executorForIdentity(identity, { project: ws.projectId, projectPath: ws.projectPath });
          const result = await manager.execInWorkspace(ws.id, {
            command: body.command,
            timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : 120000,
            readOnly: Boolean(body.readOnly),
            actorId: uid,
            executor,
          });
          return sendJson(res, 200, result);
        }
      }

      return sendJson(res, 404, { error: `Unknown project environment route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, err.status || 500, {
        error: (err && err.message) || 'Internal error',
        code: (err && err.code) || null,
        ...(err && err.errors ? { errors: err.errors } : {}),
        ...(err && err.privilegeRequest ? { privilegeRequest: err.privilegeRequest } : {}),
      });
    }
  }

  return { handleRequest };
}

module.exports = {
  createProjectEnvRoutes,
};
