import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateEd25519KeyPair, APP_VERSION } from '@pm2-webui/shared';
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
import { createNotificationEngine } from './notifications/index.js';
import { createSSEBroadcastManager } from './observability/sseManager.js';
import { createMasterServer } from './server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const startMasterNode = async () => {
  const masterDataDir =
    process.env.MASTER_DATA_DIR || path.join(os.homedir(), '.pm2-webui', 'master');
  const masterDbPath = path.join(masterDataDir, 'master.db');
  const port = Number(process.env.PORT || 3005);

  const secretsPath = path.join(masterDataDir, '.master-secrets.json');
  let persistedSecrets: { jwtSecret?: string; masterKeyPair?: ReturnType<typeof generateEd25519KeyPair> } = {};
  if (fs.existsSync(secretsPath)) {
    try {
      persistedSecrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    } catch {
      persistedSecrets = {};
    }
  }
  const jwtSecret =
    process.env.JWT_SECRET || persistedSecrets.jwtSecret || crypto.randomBytes(32).toString('hex');
  const masterKeyPair = persistedSecrets.masterKeyPair || generateEd25519KeyPair();
  if (!persistedSecrets.jwtSecret || !persistedSecrets.masterKeyPair) {
    fs.mkdirSync(masterDataDir, { recursive: true });
    fs.writeFileSync(
      secretsPath,
      JSON.stringify({ jwtSecret, masterKeyPair }),
      { mode: 0o600 },
    );
  }

  console.log('🚀 Initializing PM2 Web UI Master...');

  // 1. Initialize Master SQLite DB (migrations run automatically inside createMasterDatabase)
  const masterDb = createMasterDatabase({ dbPath: masterDbPath, logger: console });

  // 2. Repositories
  const usersRepo = createUsersRepo({ db: masterDb.db });
  const nodesRepo = createNodesRepo({ db: masterDb.db });
  const auditRepo = createAuditRepo({ db: masterDb.db });
  const settingsRepo = createSettingsRepo({ db: masterDb.db });
  const sessionsRepo = createSessionsRepo({ db: masterDb.db });
  const gitAppsRepo = createGitAppsRepo({ db: masterDb.db });
  const deploymentsRepo = createDeploymentsRepo({ db: masterDb.db });
  deploymentsRepo.failStaleBuilds();
  const recoveryCodesRepo = createRecoveryCodesRepo({ db: masterDb.db });
  const apiTokensRepo = createApiTokensRepo({ db: masterDb.db });

  // 3. Master Key Pair (persisted above)

  // 4. Modular Security Services
  const securityAuditService = createSecurityAuditService({
    auditRepo,
    logger: console,
  });

  const lockoutService = createLockoutService({
    usersRepo,
    maxAttempts: 5,
    lockoutDurationMs: 15 * 60 * 1000,
  });

  const twoFactorService = createTwoFactorService({
    usersRepo,
    recoveryCodesRepo,
    encryptionKey: jwtSecret,
  });

  const sessionService = createSessionService({
    sessionsRepo,
    jwtSecret,
  });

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
    logger: console,
  });

  await authService.ensureInitialAdmin({
    username: process.env.ADMIN_USER || 'admin',
    email: process.env.ADMIN_EMAIL || 'admin@pm2-cluster.local',
    password: process.env.ADMIN_PASSWORD || 'adminpassword123',
  });

  // 5. Notification Engine
  const notificationEngine = createNotificationEngine({
    settingsRepo,
    logger: console,
  });

  // 6. Node Registry & Relay Proxy
  const nodeRegistry = createNodeRegistry({
    nodesRepo,
    auditRepo,
    masterKeyPair,
    joinToken: process.env.CLUSTER_JOIN_TOKEN || process.env.JOIN_TOKEN,
    logger: console,
  });

  const sseBroadcastManager = createSSEBroadcastManager();

  const relayProxy = createRelayProxyEngine({
    nodeRegistry,
    logger: console,
    onMetricsFrame: (agentId, frame) => {
      sseBroadcastManager.broadcast('metrics:tick', { nodeId: agentId, frame });
    },
    onCrashEvent: (agentId, crash) => {
      sseBroadcastManager.broadcast('process:crash', { nodeId: agentId, crash });
      notificationEngine.dispatchAlert({
        event: 'crash',
        title: `Process Crash: ${crash.processName} on ${agentId}`,
        message: `Process ${crash.processName} (PID ${crash.pmId}) crashed with exit code ${crash.exitCode || 0}. Last log: ${crash.logsBefore?.slice(-1)[0]?.message || 'N/A'}`,
        nodeId: agentId,
        processName: crash.processName,
        timestamp: crash.crashedAt,
      }).catch((err) => console.error('Failed to dispatch crash alert:', err));
    },
    onErrorTraceEvent: (agentId, trace) => {
      sseBroadcastManager.broadcast('error:trace', { nodeId: agentId, trace });
    },
  });

  // 7. Initialize local AgentCore (Master is also an Agent)
  let localAgentId = 'master-node';
  const localAgentCore = createAgentCore({
    config: {
      hostname: 'master-node',
      port: port,
      dbPath: path.join(masterDataDir, 'agent.db'),
      logDir: path.join(masterDataDir, 'logs'),
    },
    onMetricFrame: (frame) => {
      sseBroadcastManager.broadcast('metrics:tick', { nodeId: localAgentId, frame });
    },
    onErrorTrace: (trace) => {
      sseBroadcastManager.broadcast('error:trace', { nodeId: localAgentId, trace });
    },
    onProcessCrash: (crash) => {
      sseBroadcastManager.broadcast('process:crash', { nodeId: localAgentId, crash });
      notificationEngine.dispatchAlert({
        event: 'crash',
        title: `Process Crash: ${crash.processName} on ${localAgentId}`,
        message: `Process ${crash.processName} (PID ${crash.pmId}) crashed with exit code ${crash.exitCode || 0}. Last log: ${crash.logsBefore?.slice(-1)[0]?.message || 'N/A'}`,
        nodeId: localAgentId,
        processName: crash.processName,
        timestamp: crash.crashedAt,
      }).catch((err) => console.error('Failed to dispatch local crash alert:', err));
    },
    logger: console,
  });
  localAgentId = localAgentCore.agentId;

  await localAgentCore.start();

  // Register master itself as an approved online node in registry
  nodesRepo.create({
    id: localAgentCore.agentId,
    hostname: os.hostname(),
    ipAddress: '127.0.0.1',
    port,
    publicKey: masterKeyPair.publicKey,
    connectivityMode: 'direct',
    status: 'online',
    version: APP_VERSION,
    enrolledAt: Date.now(),
    lastSeenAt: Date.now(),
    cpuCores: os.cpus()?.length || 1,
  });

  // 8. Start Fastify Server
  const webDistCandidates = [
    process.env.WEB_DIST_PATH,
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(__dirname, '../packages/web/dist'),
    path.resolve(__dirname, './packages/web/dist'),
    path.resolve(process.cwd(), 'packages/web/dist'),
  ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

  const webDistPath = webDistCandidates[0] || path.resolve(__dirname, '../packages/web/dist');
  const server = await createMasterServer({
    port,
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
    notificationEngine,
    sseBroadcastManager,
    webDistPath,
  });

  const address = await server.start();
  console.log(`✅ Master Server listening at ${address}`);

  // Periodically prune expired/revoked sessions
  const sessionCleanupTimer = setInterval(() => {
    sessionService.cleanExpiredSessions();
  }, 60 * 60 * 1000);
  sessionCleanupTimer.unref();

  // Graceful Shutdown
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('🛑 Shutting down Master Server...');
    clearInterval(sessionCleanupTimer);
    relayProxy.stop();
    await server.stop();
    localAgentCore.stop();
    masterDb.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return {
    server,
    localAgentCore,
    masterDb,
    authService,
    twoFactorService,
    sessionService,
    apiTokenService,
    lockoutService,
    securityAuditService,
    nodeRegistry,
    relayProxy,
    notificationEngine,
  };
};

if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
  startMasterNode().catch((err) => {
    console.error('Fatal error starting Master:', err);
    process.exit(1);
  });
}
