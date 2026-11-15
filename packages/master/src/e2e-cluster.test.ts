import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { generateEd25519KeyPair, ok, WSMessageType } from '@pm2-webui/shared';
import {
  createAgentCore,
  createMasterWsClient,
  createAgentDatabase,
  createAgentMetaRepo,
  createAgentLogsRepo,
  createAgentCrashRepo,
  createLogEngine,
} from '@pm2-webui/agent-core';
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

describe('End-to-End Cluster Smoke Test (M4 E2E)', () => {
  let tempDir: string;
  let masterDb: ReturnType<typeof createMasterDatabase>;
  let server: MasterServer;
  let localAgentCore: ReturnType<typeof createAgentCore>;
  let gitAppsRepo: ReturnType<typeof createGitAppsRepo>;
  let deploymentsRepo: ReturnType<typeof createDeploymentsRepo>;
  let nodesRepo: ReturnType<typeof createNodesRepo>;
  let relayProxy: ReturnType<typeof createRelayProxyEngine>;
  let masterKeyPair: ReturnType<typeof generateEd25519KeyPair>;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm2-e2e-smoke-'));
    const dbPath = path.join(tempDir, 'master.db');
    masterDb = createMasterDatabase({ dbPath });
    masterDb.runMigrations();

    const usersRepo = createUsersRepo({ db: masterDb.db });
    nodesRepo = createNodesRepo({ db: masterDb.db });
    const auditRepo = createAuditRepo({ db: masterDb.db });
    const settingsRepo = createSettingsRepo({ db: masterDb.db });
    const sessionsRepo = createSessionsRepo({ db: masterDb.db });
    gitAppsRepo = createGitAppsRepo({ db: masterDb.db });
    deploymentsRepo = createDeploymentsRepo({ db: masterDb.db });
    const recoveryCodesRepo = createRecoveryCodesRepo({ db: masterDb.db });
    const apiTokensRepo = createApiTokensRepo({ db: masterDb.db });

    masterKeyPair = generateEd25519KeyPair();
    const jwtSecret = 'test-jwt-secret-key-12345678901234-super-long';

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

    // Ensure Initial Admin User
    await authService.ensureInitialAdmin({
      username: 'clusteradmin',
      password: 'AdminPassword123!',
    });

    const nodeRegistry = createNodeRegistry({
      nodesRepo,
      auditRepo,
      masterKeyPair,
    });
    relayProxy = createRelayProxyEngine({ nodeRegistry });

    localAgentCore = createAgentCore({
      config: {
        dbPath: path.join(tempDir, 'agent.db'),
        logDir: path.join(tempDir, 'logs'),
      },
    });

    nodesRepo.create({
      id: localAgentCore.agentId,
      hostname: 'e2e-master-node',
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
    relayProxy?.stop();
    try {
      await server.stop();
    } catch {
      // ignore
    }
    localAgentCore.stop();
    masterDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('executes full operator workflow: login -> node listing -> process telemetry -> SSE ticket -> audit trail', async () => {
    // 1. Login -> In-memory Access Token & HttpOnly Refresh Cookie
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'clusteradmin',
        password: 'AdminPassword123!',
      },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginData = JSON.parse(loginRes.payload);
    expect(loginData.accessToken).toBeTruthy();
    const token = loginData.accessToken;

    // Verify refresh token cookie is HttpOnly, SameSite=Strict
    const setCookie = loginRes.headers['set-cookie'];
    expect(setCookie).toBeDefined();
    const cookieStr = (Array.isArray(setCookie) ? setCookie[0] : (setCookie as string)) || '';
    expect(cookieStr).toContain('pm2_refresh_token=');
    expect(cookieStr).toContain('HttpOnly');
    expect(cookieStr).toContain('SameSite=Strict');

    // 2. Query Nodes List
    const nodesRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/nodes',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(nodesRes.statusCode).toBe(200);
    const nodes = JSON.parse(nodesRes.payload);
    expect(Array.isArray(nodes)).toBe(true);
    expect(nodes.length).toBeGreaterThan(0);

    // 3. Query All Cluster Processes
    const procsRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/processes/all',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(procsRes.statusCode).toBe(200);
    const procs = JSON.parse(procsRes.payload);
    expect(Array.isArray(procs)).toBe(true);

    // 4. Issue Single-Use Stream Ticket for Real-Time SSE Stream (Zero JWTs in URLs)
    const ticketRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/stream/ticket',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = JSON.parse(ticketRes.payload);
    expect(typeof ticket).toBe('string');
    expect(ticket.length).toBe(48);

    // 5. Connect to SSE Stream using Ticket
    const streamRes = await server.fastify.inject({
      method: 'GET',
      url: `/api/v1/stream?ticket=${ticket}&testClose=true`,
    });
    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.headers['content-type']).toBe('text/event-stream');
    expect(streamRes.payload).toContain('event: connected');

    // 6. Ticket single-use check: reuse immediately fails with 401
    const reuseRes = await server.fastify.inject({
      method: 'GET',
      url: `/api/v1/stream?ticket=${ticket}`,
    });
    expect(reuseRes.statusCode).toBe(401);

    // 7. Verify Security Audit Trail Records Login Event
    const auditRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/audit',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(auditRes.statusCode).toBe(200);
    const auditData = JSON.parse(auditRes.payload);
    const logs = auditData.logs || (Array.isArray(auditData) ? auditData : []);
    expect(Array.isArray(logs)).toBe(true);
    const loginAudit = logs.find((l: any) => l.action === 'auth:login');
    expect(loginAudit).toBeDefined();
    expect(loginAudit.username).toBe('clusteradmin');
  });

  it('should manage users/roles and enforce viewer RBAC restrictions', async () => {
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'clusteradmin', password: 'AdminPassword123!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const adminToken = JSON.parse(loginRes.payload).accessToken as string;

    const createUserRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        username: 'viewuser',
        email: 'viewer@example.com',
        password: 'ViewerPassword123!',
        roleName: 'viewer',
      },
    });
    expect(createUserRes.statusCode).toBe(201);
    const createdUser = JSON.parse(createUserRes.payload);
    expect(createdUser.roleName).toBe('viewer');

    const listUsersRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/v1/users',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listUsersRes.statusCode).toBe(200);
    const users = JSON.parse(listUsersRes.payload);
    expect(users.some((u: any) => u.username === 'viewuser' && u.roleName === 'viewer')).toBe(true);

    const viewerLoginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'viewuser', password: 'ViewerPassword123!' },
    });
    expect(viewerLoginRes.statusCode).toBe(200);
    const viewerToken = JSON.parse(viewerLoginRes.payload).accessToken as string;

    const batchRes = await server.fastify.inject({
      method: 'POST',
      url: `/api/v1/nodes/${localAgentCore.agentId}/processes/batch`,
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: { targets: ['all'], action: 'restart' },
    });
    expect(batchRes.statusCode).toBe(403);

    const tokenRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/tokens',
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: { name: 'viewer-token', permissions: ['process:view'] },
    });
    expect(tokenRes.statusCode).toBe(403);

    const patchRoleRes = await server.fastify.inject({
      method: 'PATCH',
      url: `/api/v1/users/${createdUser.id}/role`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { roleName: 'operator' },
    });
    expect(patchRoleRes.statusCode).toBe(200);

    const deleteUserRes = await server.fastify.inject({
      method: 'DELETE',
      url: `/api/v1/users/${createdUser.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(deleteUserRes.statusCode).toBe(200);
  });

  it('should reconcile stale building deployments on startup via failStaleBuilds', () => {
    const appRes = gitAppsRepo.create({
      id: 'app-reconcile-1',
      name: 'reconcile-app',
      nodeId: localAgentCore.agentId,
      repoUrl: 'https://github.com/example/repo.git',
      branch: 'main',
      startScript: 'index.js',
      execMode: 'fork_mode',
      instances: 1,
      autoDeploy: false,
    });
    expect(appRes.ok).toBe(true);

    deploymentsRepo.create({
      id: 'dep-building',
      appId: 'app-reconcile-1',
      appName: 'reconcile-app',
      nodeId: localAgentCore.agentId,
      releaseId: 'rel-1',
      commitHash: 'abc123',
      branch: 'main',
      status: 'building',
      triggerType: 'manual',
      logs: '',
      startedAt: Date.now() - 10_000,
    });
    deploymentsRepo.create({
      id: 'dep-success',
      appId: 'app-reconcile-1',
      appName: 'reconcile-app',
      nodeId: localAgentCore.agentId,
      releaseId: 'rel-2',
      commitHash: 'def456',
      branch: 'main',
      status: 'success',
      triggerType: 'manual',
      logs: 'ok',
      startedAt: Date.now() - 20_000,
      finishedAt: Date.now() - 15_000,
    });

    const reconciled = deploymentsRepo.failStaleBuilds();
    expect(reconciled.ok).toBe(true);
    if (reconciled.ok) {
      expect(reconciled.value).toBe(1);
    }

    const buildingAfter = deploymentsRepo.findById('dep-building');
    const successAfter = deploymentsRepo.findById('dep-success');
    expect(buildingAfter.ok && buildingAfter.value?.status).toBe('failed');
    expect(buildingAfter.ok && buildingAfter.value?.finishedAt).toBeDefined();
    expect(successAfter.ok && successAfter.value?.status).toBe('success');
  });

  it('should tunnel requests to a remote WS agent and enforce TOFU master key pinning', async () => {
    const waitFor = async (cond: () => boolean, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'clusteradmin', password: 'AdminPassword123!' },
    });
    const adminToken = JSON.parse(loginRes.payload).accessToken as string;

    const listenAddress = await server.start();
    const port = new URL(listenAddress).port;
    const masterWsUrl = `ws://127.0.0.1:${port}`;

    const workerDb = createAgentDatabase({ dbPath: path.join(tempDir, 'worker-agent.db') });
    workerDb.runMigrations();
    const agentMetaRepo = createAgentMetaRepo({ db: workerDb.db });
    const logsRepo = createAgentLogsRepo({ db: workerDb.db });
    const crashRepo = createAgentCrashRepo({ db: workerDb.db });
    agentMetaRepo.saveKeyPair(generateEd25519KeyPair());

    const logDir = path.join(tempDir, 'worker-logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logEngine = createLogEngine({ logsRepo, crashRepo, logDir });

    const mockPm2Manager = {
      connect: async () => ok(undefined),
      disconnect: () => {},
      listProcesses: async () =>
        ok([
          {
            name: 'remote-api',
            pmId: 0,
            status: 'online' as const,
            monit: { memory: 2048, cpu: 2.5 },
            restarts: 0,
            unstableRestarts: 0,
            execMode: 'fork_mode' as const,
          },
        ]),
      describeProcess: async () =>
        ok({
          name: 'remote-api',
          pmId: 0,
          status: 'online' as const,
          monit: { memory: 2048, cpu: 2.5 },
          restarts: 0,
          unstableRestarts: 0,
          execMode: 'fork_mode' as const,
          env: { SECRET_KEY: 'topsecret', PORT: '4000' },
        }),
      executeAction: async () => ok(undefined),
      startDeployedApp: async () => ok(undefined),
      batchExecuteActions: async () => ok({ successful: ['remote-api'], failed: [] }),
      scaleProcess: async () => ok(undefined),
      triggerAction: async () => ok({ result: 'triggered' }),
      listPlugins: async () =>
        ok([
          {
            name: 'pm2-logrotate',
            version: '2.7.0',
            status: 'online' as const,
            isAllowed: true,
          },
        ]),
      installPlugin: async () => ok(undefined),
      uninstallPlugin: async () => ok(undefined),
    };

    const workerAgentId = 'remote-worker-1';

    // 1. Wrong pinned master public key must be rejected on handshake challenge
    const rejectedStatuses: string[] = [];
    const mismatchedClient = createMasterWsClient({
      masterWsUrl,
      masterPublicKey: 'wrong-pinned-key',
      agentId: workerAgentId,
      hostname: 'worker-host',
      port: 3006,
      agentMetaRepo,
      pm2Manager: mockPm2Manager,
      logEngine,
      onStatusChange: (s) => rejectedStatuses.push(s),
    });

    try {
      mismatchedClient.connect();
      await waitFor(() => rejectedStatuses.includes('disconnected'));
      const savedKey = agentMetaRepo.getMasterPublicKey();
      expect(savedKey.ok && savedKey.value).toBeNull();
    } finally {
      mismatchedClient.disconnect();
    }

    // 2. TOFU handshake, master approval, and full HTTP-over-WS tunnel
    const statuses: string[] = [];
    const workerClient = createMasterWsClient({
      masterWsUrl,
      agentId: workerAgentId,
      hostname: 'worker-host',
      port: 3006,
      agentMetaRepo,
      pm2Manager: mockPm2Manager,
      logEngine,
      onStatusChange: (s) => statuses.push(s),
    });

    let workerClient2: ReturnType<typeof createMasterWsClient> | null = null;
    try {
      workerClient.connect();
      await waitFor(() => statuses.includes('enrolled'));

      const pinnedAfterTofu = agentMetaRepo.getMasterPublicKey();
      expect(pinnedAfterTofu.ok && pinnedAfterTofu.value).toBe(masterKeyPair.publicKey);

      const approveRes = await server.fastify.inject({
        method: 'POST',
        url: `/api/v1/nodes/${workerAgentId}/approve`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(approveRes.statusCode).toBe(200);

      workerClient.disconnect();

      // Reconnect using persisted TOFU key in agentMetaRepo
      let worker2Enrolled = false;
      workerClient2 = createMasterWsClient({
        masterWsUrl,
        agentId: workerAgentId,
        hostname: 'worker-host',
        port: 3006,
        agentMetaRepo,
        pm2Manager: mockPm2Manager,
        logEngine,
        onStatusChange: (s) => {
          if (s === 'enrolled') worker2Enrolled = true;
        },
      });
      workerClient2.connect();
      await waitFor(() => worker2Enrolled && relayProxy.isAgentConnected(workerAgentId));

      const nodeRecord = nodesRepo.findById(workerAgentId);
      expect(nodeRecord.ok && nodeRecord.value?.connectivityMode).toBe('relay');

      // Plaintext frames must be rejected on an E2EE session
      relayProxy.handleAgentMessage(
        workerAgentId,
        JSON.stringify({
          id: 'spoof-1',
          type: WSMessageType.METRICS_FRAME,
          payload: { nodeId: workerAgentId, timestamp: Date.now(), host: {}, processes: [] },
          timestamp: Date.now(),
        }),
      );
      expect(relayProxy.getLatestMetricsForNode(workerAgentId)).toBeNull();

      // Encrypted telemetry from worker must decrypt and populate Master cache
      const ts = Date.now();
      workerClient2.sendMetrics({
        timestamp: ts,
        host: {
          timestamp: ts,
          cpu: { usagePercent: 12, cores: 2, load1m: 0.2, load5m: 0.2, load15m: 0.2 },
          memory: { total: 1024, used: 512, free: 512, swapTotal: 0, swapUsed: 0 },
          disk: { total: 2048, used: 1024, free: 1024, usagePercent: 50 },
          network: { rxSec: 100, txSec: 200 },
        },
        processes: [],
      });
      await waitFor(() => relayProxy.getLatestMetricsForNode(workerAgentId) !== null);
      expect(relayProxy.getLatestMetricsForNode(workerAgentId)?.host.cpu.usagePercent).toBe(12);

      const procsRes = await server.fastify.inject({
        method: 'GET',
        url: `/api/v1/nodes/${workerAgentId}/processes`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(procsRes.statusCode).toBe(200);
      expect(JSON.parse(procsRes.payload)[0].name).toBe('remote-api');

      const envRes = await server.fastify.inject({
        method: 'GET',
        url: `/api/v1/nodes/${workerAgentId}/processes/remote-api/env`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(envRes.statusCode).toBe(200);
      expect(JSON.parse(envRes.payload).env.SECRET_KEY).not.toBe('topsecret');

      const revealRes = await server.fastify.inject({
        method: 'POST',
        url: `/api/v1/nodes/${workerAgentId}/processes/remote-api/reveal-env`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { key: 'SECRET_KEY' },
      });
      expect(revealRes.statusCode).toBe(200);
      expect(JSON.parse(revealRes.payload).value).toBe('topsecret');

      const logsRawRes = await server.fastify.inject({
        method: 'GET',
        url: `/api/v1/nodes/${workerAgentId}/logs/raw?processName=remote-api`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(logsRawRes.statusCode).toBe(200);
      expect(JSON.parse(logsRawRes.payload)).toEqual({ lines: [], total: 0 });

      const now = Date.now();
      const logsTreeRes = await server.fastify.inject({
        method: 'GET',
        url: `/api/v1/nodes/${workerAgentId}/logs/tree?processName=remote-api&granularity=1m&from=${now - 3_600_000}&to=${now}`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(logsTreeRes.statusCode).toBe(200);
      expect(Array.isArray(JSON.parse(logsTreeRes.payload))).toBe(true);

      const pluginsRes = await server.fastify.inject({
        method: 'GET',
        url: `/api/v1/nodes/${workerAgentId}/plugins`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(pluginsRes.statusCode).toBe(200);
      expect(JSON.parse(pluginsRes.payload)[0].name).toBe('pm2-logrotate');

      // Remote plugin install/uninstall over WS tunnel
      const installRes = await server.fastify.inject({
        method: 'POST',
        url: `/api/v1/nodes/${workerAgentId}/plugins/install`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { pluginName: 'pm2-logrotate' },
      });
      expect(installRes.statusCode).toBe(200);

      const uninstallRes = await server.fastify.inject({
        method: 'POST',
        url: `/api/v1/nodes/${workerAgentId}/plugins/uninstall`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { pluginName: 'pm2-logrotate' },
      });
      expect(uninstallRes.statusCode).toBe(200);

      // Prototype key must not leak from reveal-env
      const protoRes = await server.fastify.inject({
        method: 'POST',
        url: `/api/v1/nodes/${workerAgentId}/processes/remote-api/reveal-env`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { key: 'constructor' },
      });
      expect(protoRes.statusCode).toBe(404);
    } finally {
      workerClient2?.disconnect();
      workerClient.disconnect();
      logEngine.stop();
      workerDb.close();
    }
  });
});
