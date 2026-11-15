import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { generateEd25519KeyPair } from '@pm2-webui/shared';
import { createAgentCore } from '@pm2-webui/agent-core';
import {
  createMasterDatabase,
  createUsersRepo,
  createNodesRepo,
  createAuditRepo,
  createSettingsRepo,
  createSessionsRepo,
  createGitAppsRepo,
  createDeploymentsRepo,
  createRecoveryCodesRepo,
  createApiTokensRepo,
} from './db/index.js';
import {
  createAuthService,
  createTwoFactorService,
  createSessionService,
  createApiTokenService,
  createLockoutService,
  createSecurityAuditService,
} from './security/index.js';
import { createNodeRegistry } from './registry/index.js';
import { createRelayProxyEngine } from './relay/index.js';
import { createMasterServer, MasterServer } from './server.js';

describe('Master REST API & Server Integration', () => {
  let tempDir: string;
  let masterDb: ReturnType<typeof createMasterDatabase>;
  let server: MasterServer;
  let localAgentCore: ReturnType<typeof createAgentCore>;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm2-server-test-'));
    const dbPath = path.join(tempDir, 'master.db');
    masterDb = createMasterDatabase({ dbPath });
    masterDb.runMigrations();

    const usersRepo = createUsersRepo({ db: masterDb.db });
    const nodesRepo = createNodesRepo({ db: masterDb.db });
    const auditRepo = createAuditRepo({ db: masterDb.db });
    const settingsRepo = createSettingsRepo({ db: masterDb.db });
    const sessionsRepo = createSessionsRepo({ db: masterDb.db });
    const gitAppsRepo = createGitAppsRepo({ db: masterDb.db });
    const deploymentsRepo = createDeploymentsRepo({ db: masterDb.db });
    const recoveryCodesRepo = createRecoveryCodesRepo({ db: masterDb.db });
    const apiTokensRepo = createApiTokensRepo({ db: masterDb.db });
    const masterKeyPair = generateEd25519KeyPair();
    const jwtSecret = 'test-jwt-secret-key-12345678901234';

    const securityAuditService = createSecurityAuditService({ auditRepo });
    const lockoutService = createLockoutService({ usersRepo });
    const twoFactorService = createTwoFactorService({
      usersRepo,
      recoveryCodesRepo,
      encryptionKey: jwtSecret,
    });
    const sessionService = createSessionService({ sessionsRepo, jwtSecret });
    const apiTokenService = createApiTokenService({
      apiTokensRepo,
      usersRepo,
      tokenSecret: jwtSecret,
    });

    const authService = createAuthService({
      usersRepo,
      lockoutService,
      twoFactorService,
      sessionService,
      securityAuditService,
      masterKeyPair,
      jwtSecret,
    });

    await authService.ensureInitialAdmin({
      username: 'admin',
      email: 'admin@test.local',
      password: 'adminpassword123',
    });

    const nodeRegistry = createNodeRegistry({
      nodesRepo,
      auditRepo,
      masterKeyPair,
    });

    const relayProxy = createRelayProxyEngine({
      nodeRegistry,
    });

    localAgentCore = createAgentCore({
      config: {
        dbPath: path.join(tempDir, 'agent.db'),
        logDir: path.join(tempDir, 'logs'),
      },
    });

    nodesRepo.create({
      id: localAgentCore.agentId,
      hostname: 'master-test-node',
      ipAddress: '127.0.0.1',
      port: 3005,
      publicKey: masterKeyPair.publicKey,
      connectivityMode: 'direct',
      status: 'online',
      version: '1.0.0',
      enrolledAt: Date.now(),
      lastSeenAt: Date.now(),
    });

    server = await createMasterServer({
      port: 0,
      authService,
      twoFactorService,
      sessionService,
      apiTokenService,
      lockoutService,
      securityAuditService,
      usersRepo,
      nodeRegistry,
      relayProxy,
      auditRepo,
      settingsRepo,
      gitAppsRepo,
      deploymentsRepo,
      localAgentCore,
    });
  });

  afterEach(async () => {
    await server.stop();
    localAgentCore.stop();
    masterDb.close();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('authenticates admin and allows querying protected endpoints', async () => {
    // 1. Login
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: 'adminpassword123',
      },
    });

    expect(loginRes.statusCode).toBe(200);
    const loginBody = JSON.parse(loginRes.body);
    expect(loginBody.accessToken).toBeDefined();
    const token = loginBody.accessToken;

    // 2. Fetch /api/v1/nodes
    const nodesRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/nodes',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    expect(nodesRes.statusCode).toBe(200);
    const nodes = JSON.parse(nodesRes.body);
    expect(Array.isArray(nodes)).toBe(true);
    expect(nodes.length).toBe(1);
    expect(nodes[0].hostname).toBe('master-test-node');

    // 3. Create a Git App
    const createAppRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/deploy/apps',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      payload: {
        name: 'web-service',
        nodeId: localAgentCore.agentId,
        repoUrl: 'https://github.com/org/web-service.git',
        branch: 'main',
        startScript: 'dist/index.js',
        instances: 2,
        autoDeploy: true,
      },
    });

    expect(createAppRes.statusCode).toBe(201);
    const appBody = JSON.parse(createAppRes.body);
    expect(appBody.id).toBeDefined();
    expect(appBody.name).toBe('web-service');
    expect(appBody.webhookSecret).toBeDefined();

    // 4. Query /api/v1/deploy/apps
    const listAppsRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/deploy/apps',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    expect(listAppsRes.statusCode).toBe(200);
    const apps = JSON.parse(listAppsRes.body);
    expect(apps.length).toBe(1);
    expect(apps[0].name).toBe('web-service');

    // 5. Query Audit Logs
    const auditRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/audit',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    expect(auditRes.statusCode).toBe(200);
    const auditBody = JSON.parse(auditRes.body);
    expect(auditBody.total).toBeGreaterThan(0);
  });

  it('handles 2FA setup, enable, status, and empty JSON payload without error', async () => {
    // 1. Login to get JWT access token
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: 'adminpassword123',
      },
    });
    const token = JSON.parse(loginRes.body).accessToken;

    // 2. Setup 2FA (verifying empty body with application/json header succeeds)
    const setupRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/2fa/setup',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });

    expect(setupRes.statusCode).toBe(200);
    const setupBody = JSON.parse(setupRes.body);
    expect(setupBody.secret).toBeDefined();
    expect(setupBody.otpauthUri).toContain('otpauth://totp/');
    expect(setupBody.recoveryCodes).toHaveLength(8);

    // 3. Enable 2FA with generated TOTP code
    const { generateTotpCode } = await import('@pm2-webui/shared');
    const validCode = generateTotpCode(setupBody.secret);

    const enableRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/2fa/enable',
      headers: {
        Authorization: `Bearer ${token}`,
      },
      payload: {
        secret: setupBody.secret,
        code: `${validCode.slice(0, 3)} ${validCode.slice(3)}`, // formatted with space
        recoveryCodes: setupBody.recoveryCodes,
      },
    });

    expect(enableRes.statusCode).toBe(200);

    // 4. Query 2FA status
    const statusRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/auth/2fa/status',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    expect(statusRes.statusCode).toBe(200);
    const statusBody = JSON.parse(statusRes.body);
    expect(statusBody.enabled).toBe(true);
    expect(statusBody.hasRecoveryCodes).toBe(true);
  });

  it('rejects unauthorized requests on protected endpoints', async () => {
    const res = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/nodes',
    });
    expect(res.statusCode).toBe(401);
  });

  it('supports deleting worker nodes while preventing deletion of local master node', async () => {
    // 1. Admin login
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: 'adminpassword123',
      },
    });
    const token = JSON.parse(loginRes.body).accessToken;

    // 2. Prevent deleting master node
    const deleteMasterRes = await server.fastify.inject({
      method: 'DELETE',
      url: `/api/v1/nodes/${localAgentCore.agentId}`,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(deleteMasterRes.statusCode).toBe(400);
    expect(JSON.parse(deleteMasterRes.body).message).toContain('Cannot delete the local Master node');

    // 3. Register a dummy worker node to delete
    const workerNodeId = 'worker-node-delete-test';
    const nodesRepo = (masterDb as any).db;
    nodesRepo
      .prepare(
        'INSERT INTO nodes (id, hostname, ip_address, port, public_key, connectivity_mode, status, version, enrolled_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        workerNodeId,
        'worker-1.internal',
        '10.0.0.5',
        3006,
        'dummy-pubkey',
        'relay',
        'offline',
        '1.0.0',
        Date.now(),
        Date.now(),
      );

    // Verify worker exists
    const getWorkerRes = await server.fastify.inject({
      method: 'GET',
      url: `/api/v1/nodes/${workerNodeId}`,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(getWorkerRes.statusCode).toBe(200);

    // 4. Delete the worker node
    const deleteWorkerRes = await server.fastify.inject({
      method: 'DELETE',
      url: `/api/v1/nodes/${workerNodeId}`,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(deleteWorkerRes.statusCode).toBe(200);
    expect(JSON.parse(deleteWorkerRes.body).success).toBe(true);

    // Verify node is deleted
    const verifyDeletedRes = await server.fastify.inject({
      method: 'GET',
      url: `/api/v1/nodes/${workerNodeId}`,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(verifyDeletedRes.statusCode).toBe(404);
  });

  it('supports querying process git deployment status', async () => {
    // 1. Admin login
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: 'adminpassword123',
      },
    });
    const token = JSON.parse(loginRes.body).accessToken;

    // 2. Query git status for untracked process
    const statusRes = await server.fastify.inject({
      method: 'GET',
      url: `/api/v1/nodes/${localAgentCore.agentId}/processes/untracked-proc/git/status`,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    expect(statusRes.statusCode).toBe(200);
    const body = JSON.parse(statusRes.body);
    expect(body.isTracked).toBe(false);
    expect(body.gitApp).toBeNull();
  });

  it('sets HttpOnly cookie on login and enables cookie-based token refresh', async () => {
    // 1. Login
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: 'adminpassword123',
      },
    });

    expect(loginRes.statusCode).toBe(200);
    const setCookie = loginRes.headers['set-cookie'];
    expect(setCookie).toBeDefined();
    const cookieStr = (Array.isArray(setCookie) ? setCookie[0] : (setCookie as string)) || '';
    expect(cookieStr).toContain('pm2_refresh_token=');
    expect(cookieStr).toContain('HttpOnly');
    expect(cookieStr).toContain('SameSite=Strict');
    expect(cookieStr).toContain('Path=/api/v1/auth');

    // Extract cookie value
    const match = cookieStr.match(/pm2_refresh_token=([^;]+)/);
    expect(match).toBeTruthy();
    const refreshTokenVal = match![1];

    // 2. Refresh access token using cookie with empty body
    const refreshRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        cookie: `pm2_refresh_token=${refreshTokenVal}`,
      },
      payload: {},
    });

    expect(refreshRes.statusCode).toBe(200);
    const refreshBody = JSON.parse(refreshRes.body);
    expect(refreshBody.accessToken).toBeDefined();
  });

  it('protects webhook endpoint against malformed/truncated signatures without crashing', async () => {
    // 1. Create a dummy git app in database
    const appId = 'webhook-dos-test-app';
    const db = (masterDb as any).db;
    db.prepare(
      'INSERT INTO git_apps (id, name, node_id, repo_url, branch, webhook_secret, auto_deploy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      appId,
      'test-app',
      localAgentCore.agentId,
      'https://github.com/org/repo.git',
      'main',
      'super-secret-key-123',
      1,
      Date.now(),
      Date.now(),
    );

    // 2. Send truncated signature (length mismatch vs 64-char hex)
    const truncatedRes = await server.fastify.inject({
      method: 'POST',
      url: `/api/v1/deploy/webhook/${appId}`,
      headers: {
        'x-hub-signature-256': 'sha256=truncated',
        'content-type': 'application/json',
      },
      payload: {
        ref: 'refs/heads/main',
      },
    });

    // Must return 401 INVALID_SIGNATURE and not throw RangeError (500)
    expect(truncatedRes.statusCode).toBe(401);
    expect(JSON.parse(truncatedRes.body).code).toBe('INVALID_SIGNATURE');
  });

  it('supports single-use ticket-based SSE stream authentication without credentials in URLs', async () => {
    // 1. Authenticate to get access token
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'adminpassword123' },
    });
    const accessToken = JSON.parse(loginRes.body).accessToken;

    // 2. Reject stream without ticket
    const noTicketRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/stream',
    });
    expect(noTicketRes.statusCode).toBe(401);

    // 3. Reject stream with invalid ticket
    const invalidTicketRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/stream?ticket=bogus-ticket-123',
    });
    expect(invalidTicketRes.statusCode).toBe(401);

    // 4. Request single-use stream ticket
    const ticketRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/stream/ticket',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = JSON.parse(ticketRes.body);
    expect(ticket).toBeDefined();
    expect(typeof ticket).toBe('string');

    // 5. Connect to stream with valid ticket
    const streamRes = await server.fastify.inject({
      method: 'GET',
      url: `/api/v1/stream?ticket=${ticket}&testClose=true`,
    });
    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.headers['content-type']).toContain('text/event-stream');
    expect(streamRes.body).toContain('event: connected');

    // 6. Verify ticket cannot be reused (single-use)
    const reuseRes = await server.fastify.inject({
      method: 'GET',
      url: `/api/v1/stream?ticket=${ticket}`,
    });
    expect(reuseRes.statusCode).toBe(401);
  });

  it('blocks install.sh header injection, protects /metrics, and restricts PAT/route RBAC', async () => {
    const injectRes = await server.fastify.inject({
      method: 'GET',
      url: '/install.sh',
      headers: { 'x-forwarded-host': 'evil.com$(id)' },
    });
    expect(injectRes.statusCode).toBe(400);

    const metricsRes = await server.fastify.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.statusCode).toBe(401);

    // Login as admin, create read-only PAT, verify it cannot escalate
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'adminpassword123' },
    });
    const adminToken = JSON.parse(loginRes.body).accessToken;

    const patRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: 'ro-pat', permissions: ['node:view'] },
    });
    expect(patRes.statusCode).toBe(201);
    const pat = JSON.parse(patRes.body).rawToken;

    const batchWithRoPat = await server.fastify.inject({
      method: 'POST',
      url: `/api/v1/nodes/${localAgentCore.agentId}/processes/batch`,
      headers: { authorization: `Bearer ${pat}` },
      payload: { action: 'restart', targets: ['app'] },
    });
    expect(batchWithRoPat.statusCode).toBe(403);

    // Timeline requires audit:view permission
    const timelineDenied = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/timeline',
      headers: { authorization: `Bearer ${pat}` },
    });
    expect(timelineDenied.statusCode).toBe(403);
  });
});
