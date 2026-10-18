import WebSocket from 'ws';
import crypto from 'node:crypto';
import os from 'node:os';
import {
  WSMessage,
  WSMessageType,
  HandshakeInitPayload,
  HandshakeChallengePayload,
  HandshakeResponsePayload,
  HandshakeAckPayload,
  signData,
  verifyData,
  generateX25519KeyPair,
  deriveRelaySessionKey,
  encryptWithKey,
  decryptWithKey,
  MetricFrame,
  CrashEvent,
  ErrorTraceItem,
  APP_VERSION,
} from '@pm2-webui/shared';
import { AgentMetaRepo } from '../db/repos/agentMetaRepo.js';
import { Pm2Manager } from '../pm2/index.js';
import { LogEngine } from '../logging/index.js';
import { MetricsCollector } from '../metrics/index.js';
import { AgentMetricsRepo } from '../db/repos/agentMetricsRepo.js';
import { AgentErrorTraceRepo } from '../db/repos/agentErrorTraceRepo.js';
import { AgentCrashRepo } from '../db/repos/agentCrashRepo.js';
import { DeployEngine } from '../deploy/index.js';
import {
  getProcessCommitHistory,
  executeProcessGitPull,
  executeProcessGitRollback,
} from '../pm2/gitOps.js';

export interface MasterWsClientDeps {
  readonly masterWsUrl: string;
  readonly masterPublicKey?: string;
  readonly agentId: string;
  readonly hostname: string;
  readonly ipAddress?: string;
  readonly port: number;
  readonly joinToken?: string;
  readonly agentMetaRepo: AgentMetaRepo;
  readonly pm2Manager: Pm2Manager;
  readonly deployEngine?: DeployEngine;
  readonly logEngine: LogEngine;
  readonly metricsCollector?: MetricsCollector;
  readonly metricsRepo?: AgentMetricsRepo;
  readonly errorTraceRepo?: AgentErrorTraceRepo;
  readonly crashRepo?: AgentCrashRepo;
  readonly onStatusChange?: (
    status: 'connected' | 'handshaking' | 'enrolled' | 'disconnected',
  ) => void;
  readonly logger?: {
    readonly info: (msg: string, ...args: unknown[]) => void;
    readonly warn: (msg: string, ...args: unknown[]) => void;
    readonly error: (msg: string, ...args: unknown[]) => void;
  };
}

export interface MasterWsClient {
  readonly connect: () => void;
  readonly disconnect: () => void;
  readonly sendMetrics: (frame: MetricFrame) => void;
  readonly sendCrashEvent: (crash: CrashEvent) => void;
  readonly sendErrorTrace: (trace: ErrorTraceItem) => void;
  readonly isConnected: () => boolean;
}

export const createMasterWsClient = (deps: MasterWsClientDeps): MasterWsClient => {
  const {
    masterWsUrl,
    masterPublicKey,
    agentId,
    hostname,
    ipAddress,
    port,
    joinToken,
    agentMetaRepo,
    pm2Manager,
    deployEngine,
    logEngine,
    metricsCollector,
    metricsRepo,
    errorTraceRepo,
    crashRepo,
    onStatusChange,
    logger,
  } = deps;

  let ws: WebSocket | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempts = 0;
  let isClosedExplicitly = false;
  let enrolled = false;
  let sessionKey: Buffer | null = null;
  let pendingSessionKey: Buffer | null = null;

  const send = (msg: WSMessage) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (sessionKey) {
      const envelope: WSMessage<string> = {
        id: msg.id,
        type: WSMessageType.ENCRYPTED_ENVELOPE,
        payload: encryptWithKey(JSON.stringify(msg), sessionKey),
        timestamp: Date.now(),
      };
      ws.send(JSON.stringify(envelope));
    } else {
      ws.send(JSON.stringify(msg));
    }
  };

  const handleMessage = async (dataStr: string) => {
    try {
      const outer = JSON.parse(dataStr) as WSMessage<any>;
      let msg = outer;
      if (sessionKey) {
        if (outer.type !== WSMessageType.ENCRYPTED_ENVELOPE || typeof outer.payload !== 'string') {
          logger?.warn(`Rejected unencrypted frame (${outer.type}) on E2EE session`);
          return;
        }
        msg = JSON.parse(decryptWithKey(outer.payload, sessionKey)) as WSMessage<any>;
      }

      switch (msg.type) {
        case WSMessageType.AGENT_HANDSHAKE_CHALLENGE: {
          const challengePayload = msg.payload as HandshakeChallengePayload;
          const existingMasterRes = agentMetaRepo.getMasterPublicKey();
          const pinnedKey =
            masterPublicKey || (existingMasterRes.ok ? existingMasterRes.value : null);

          if (pinnedKey && pinnedKey !== challengePayload.masterPublicKey) {
            logger?.error(
              'Master public key mismatch against pinned key! Rejecting handshake.',
            );
            onStatusChange?.('disconnected');
            disconnect();
            break;
          }

          if (
            !challengePayload.ecdhPublicKey ||
            !challengePayload.masterSignature ||
            !verifyData(
              `${challengePayload.challenge}:${challengePayload.ecdhPublicKey}`,
              challengePayload.masterSignature,
              challengePayload.masterPublicKey,
            )
          ) {
            logger?.error('Master challenge missing valid ECDHE key or signature! Rejecting.');
            onStatusChange?.('disconnected');
            disconnect();
            break;
          }

          if (!pinnedKey) {
            agentMetaRepo.saveMasterPublicKey(challengePayload.masterPublicKey);
          }

          const keyPairRes = agentMetaRepo.getKeyPair();
          if (!keyPairRes.ok || !keyPairRes.value) return;

          const agentEcdh = generateX25519KeyPair();
          pendingSessionKey = deriveRelaySessionKey(
            agentEcdh.privateKey,
            challengePayload.ecdhPublicKey,
            challengePayload.challenge,
          );

          const timestamp = Date.now();
          const dataToSign = `${challengePayload.challenge}:${timestamp}:${agentEcdh.publicKey}:${challengePayload.ecdhPublicKey}`;
          const sigRes = signData(dataToSign, keyPairRes.value.privateKey);

          if (sigRes.ok) {
            const respPayload: HandshakeResponsePayload = {
              signature: sigRes.value,
              timestamp,
              ecdhPublicKey: agentEcdh.publicKey,
            };
            send({
              id: msg.id,
              type: WSMessageType.AGENT_HANDSHAKE_RESPONSE,
              payload: respPayload,
              timestamp: Date.now(),
            });
            onStatusChange?.('handshaking');
          }
          break;
        }

        case WSMessageType.AGENT_HANDSHAKE_ACK: {
          const ackPayload = msg.payload as HandshakeAckPayload;
          logger?.info(`Master handshake ACK received. Enrolled status: ${ackPayload.status}`);
          if (ackPayload.status === 'online') {
            sessionKey = pendingSessionKey;
            pendingSessionKey = null;
            enrolled = true;
            onStatusChange?.('enrolled');
            startHeartbeat();
          } else if (ackPayload.status === 'pending') {
            pendingSessionKey = null;
            enrolled = true;
            onStatusChange?.('enrolled');
          }
          break;
        }

        case WSMessageType.AGENT_HANDSHAKE_REJECT: {
          logger?.warn('Agent handshake rejected by Master');
          onStatusChange?.('disconnected');
          disconnect();
          break;
        }

        case WSMessageType.HEARTBEAT_PONG: {
          break;
        }

        case WSMessageType.PROCESS_ACTION_REQ: {
          const actionReq = msg.payload as any;
          if (actionReq.action === 'deploy') {
            if (!deployEngine) {
              send({
                id: msg.id,
                type: WSMessageType.PROCESS_ACTION_RES,
                payload: { success: false, error: 'DeployEngine not configured on this agent' },
                timestamp: Date.now(),
              });
              break;
            }
            const app = actionReq.app || {
              id: actionReq.appId || actionReq.target,
              name: actionReq.target,
              branch: actionReq.branch || actionReq.options?.branch || 'main',
              repoUrl: actionReq.repoUrl,
            };
            const depRes = await deployEngine.deployApp(app, {
              commitHash: actionReq.commitHash || actionReq.options?.commitHash,
              branch: actionReq.branch || actionReq.options?.branch,
              triggerType: actionReq.triggerType || 'manual',
              triggeredByUsername: actionReq.triggeredByUsername || 'Cluster Orchestrator',
            });
            send({
              id: msg.id,
              type: WSMessageType.PROCESS_ACTION_RES,
              payload: depRes.ok
                ? { success: true, deployment: depRes.value }
                : { success: false, error: depRes.error.message },
              timestamp: Date.now(),
            });
          } else if (actionReq.action === 'rollback') {
            if (!deployEngine) {
              send({
                id: msg.id,
                type: WSMessageType.PROCESS_ACTION_RES,
                payload: { success: false, error: 'DeployEngine not configured on this agent' },
                timestamp: Date.now(),
              });
              break;
            }
            const app = actionReq.app || {
              id: actionReq.appId || actionReq.target,
              name: actionReq.target,
            };
            const releaseId =
              actionReq.releaseId || actionReq.options?.releaseId || actionReq.commitHash || '';
            const rollbackRes = await deployEngine.rollbackApp(app, releaseId, {
              triggeredByUsername: actionReq.triggeredByUsername || 'Cluster Orchestrator',
            });
            send({
              id: msg.id,
              type: WSMessageType.PROCESS_ACTION_RES,
              payload: rollbackRes.ok
                ? { success: true, deployment: rollbackRes.value }
                : { success: false, error: rollbackRes.error.message },
              timestamp: Date.now(),
            });
          } else if (actionReq.action === 'trigger') {
            const actionName = actionReq.actionName || actionReq.options?.env?.actionName;
            let params = actionReq.params;
            if (!params && actionReq.options?.env?.params) {
              try {
                params = JSON.parse(actionReq.options.env.params);
              } catch {
                params = undefined;
              }
            }
            let pmId = typeof actionReq.target === 'number'
              ? actionReq.target
              : /^\d+$/.test(String(actionReq.target))
                ? Number(actionReq.target)
                : NaN;
            if (Number.isNaN(pmId)) {
              const desc = await pm2Manager.describeProcess(String(actionReq.target), 'high');
              if (desc.ok && desc.value) pmId = desc.value.pmId;
            }
            const result = Number.isNaN(pmId)
              ? { ok: false, error: { code: 'NOT_FOUND', message: `Process "${actionReq.target}" not found` } }
              : await pm2Manager.triggerAction(pmId, actionName, params, 'high');
            send({
              id: msg.id,
              type: WSMessageType.PROCESS_ACTION_RES,
              payload: result,
              timestamp: Date.now(),
            });
          } else {
            const result = await pm2Manager.executeAction(actionReq);
            send({
              id: msg.id,
              type: WSMessageType.PROCESS_ACTION_RES,
              payload: result,
              timestamp: Date.now(),
            });
          }
          break;
        }

        case WSMessageType.RELAY_TUNNEL_OPEN: {
          const openPayload = msg.payload as {
            tunnelId: string;
            path: string;
            method: string;
            body?: any;
          };
          const tunnelPath = (openPayload.path || '').split('?')[0] || '';
          const replyTunnel = (data: unknown) =>
            send({
              id: msg.id,
              type: WSMessageType.RELAY_TUNNEL_DATA,
              payload: {
                tunnelId: openPayload.tunnelId,
                chunk: JSON.stringify(data),
                isFinal: true,
              },
              timestamp: Date.now(),
            });

          if (tunnelPath === '/logs/tree') {
            const summariesRes = logEngine.querySummaries(
              openPayload.body?.processName,
              openPayload.body?.granularity,
              openPayload.body?.from,
              openPayload.body?.to,
            );
            replyTunnel(summariesRes.ok ? summariesRes.value : []);
          } else if (tunnelPath === '/logs') {
            const queryRes = logEngine.queryRawLogs({
              processName: openPayload.body?.processName || 'all',
              stream: openPayload.body?.stream || 'both',
              from: openPayload.body?.from,
              to: openPayload.body?.to,
              search: openPayload.body?.search,
              isRegex: openPayload.body?.isRegex,
              limit: openPayload.body?.limit || 100,
              offset: openPayload.body?.offset || 0,
            });
            replyTunnel(queryRes.ok ? queryRes.value : { lines: [], total: 0 });
          } else if (tunnelPath === '/crashes') {
            const crashRes = crashRepo
              ? crashRepo.list(openPayload.body?.processName, openPayload.body?.limit || 50)
              : { ok: true, value: [] };
            replyTunnel(crashRes.ok ? crashRes.value : []);
          } else if (tunnelPath === '/errors' || tunnelPath.match(/^\/errors\/[^/]+\/resolve$/)) {
            if (openPayload.method === 'POST' && tunnelPath.endsWith('/resolve')) {
              const match = tunnelPath.match(/^\/errors\/([^/]+)\/resolve$/);
              if (match && match[1] && errorTraceRepo) {
                errorTraceRepo.resolve(decodeURIComponent(match[1]));
              }
              replyTunnel({ success: true });
            } else {
              const filter = openPayload.body || {};
              const tracesRes = errorTraceRepo ? errorTraceRepo.list(filter) : { ok: true, value: [] };
              replyTunnel(tracesRes.ok ? tracesRes.value : []);
            }
          } else if (tunnelPath.match(/^\/processes\/[^/]+\/metrics$/)) {
            const match = tunnelPath.match(/^\/processes\/([^/]+)\/metrics$/);
            const procName = match && match[1] ? decodeURIComponent(match[1]) : '';
            const fromTs = openPayload.body?.from || Date.now() - 24 * 60 * 60 * 1000;
            const toTs = openPayload.body?.to || Date.now();
            const bucketMs = openPayload.body?.bucketMs;

            let history: any[] = [];
            if (metricsRepo && procName) {
              const res = metricsRepo.queryProcessMetricsRange(procName, fromTs, toTs, bucketMs);
              if (res.ok) history = [...res.value];
            }

            const recentProc = metricsCollector?.getRecentProcessSamples(procName) || [];
            if (toTs >= Date.now() - 15 * 60 * 1000 && !bucketMs) {
              const map = new Map<number, any>();
              for (const item of history) map.set(item.timestamp, item);
              for (const item of recentProc) map.set(item.timestamp, item);
              history = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
            }
            replyTunnel(history);
          } else if (tunnelPath.match(/^\/processes\/[^/]+\/git\/(commits|pull|rollback)$/)) {
            const match = tunnelPath.match(/^\/processes\/([^/]+)\/git\/(commits|pull|rollback)$/);
            const procName = match && match[1] ? decodeURIComponent(match[1]) : '';
            const gitOp = match?.[2];
            const listRes = await pm2Manager.listProcesses('high');
            const proc = listRes.ok
              ? listRes.value.find((p) => p.name === procName || String(p.pmId) === procName)
              : null;
            if (!proc || !proc.cwd) {
              replyTunnel({ error: `Process "${procName}" or working directory not found` });
              break;
            }
            if (gitOp === 'commits') {
              const commitsRes = await getProcessCommitHistory(proc.cwd, openPayload.body?.limit || 20);
              replyTunnel(commitsRes.ok ? commitsRes.value : { error: commitsRes.error.message });
            } else if (gitOp === 'pull') {
              const rebase = openPayload.body?.rebase !== false;
              const pullRes = await executeProcessGitPull(proc.cwd, rebase);
              if (!pullRes.ok) {
                replyTunnel({ error: pullRes.error.message });
                break;
              }
              await pm2Manager.executeAction({ action: 'restart', target: proc.pmId }, 'high');
              replyTunnel({ success: true, ...pullRes.value });
            } else {
              const commitHash = openPayload.body?.commitHash;
              if (!commitHash) {
                replyTunnel({ error: 'Commit hash is required for rollback' });
                break;
              }
              const rollbackRes = await executeProcessGitRollback(proc.cwd, commitHash);
              if (!rollbackRes.ok) {
                replyTunnel({ error: rollbackRes.error.message });
                break;
              }
              await pm2Manager.executeAction({ action: 'restart', target: proc.pmId }, 'high');
              replyTunnel({ success: true, ...rollbackRes.value });
            }
          } else if (tunnelPath === '/processes') {
            const listRes = await pm2Manager.listProcesses('normal');
            replyTunnel(listRes.ok ? listRes.value : []);
          } else if (tunnelPath === '/metrics') {
            let currentMetric: any = null;
            let historyList: any[] = [];

            if (metricsCollector) {
              const curRes = await metricsCollector.collectCurrentMetrics();
              if (curRes.ok) {
                currentMetric = curRes.value;
              }
              const recent = metricsCollector.getRecentSamples();
              const fromTs = openPayload.body?.from || Date.now() - 24 * 60 * 60 * 1000;
              const toTs = openPayload.body?.to || Date.now();
              const bucketMs = openPayload.body?.bucketMs;
              const limit = openPayload.body?.limit || 1000;

              let dbHistory: readonly any[] = [];
              if (metricsRepo) {
                const histRes = metricsRepo.queryRange(fromTs, toTs, bucketMs);
                if (histRes.ok) dbHistory = histRes.value;
              }

              const map = new Map<number, any>();
              for (const item of dbHistory) map.set(item.timestamp, item);
              if (toTs >= Date.now() - 15 * 60 * 1000 && !bucketMs) {
                for (const item of recent) map.set(item.timestamp, item);
              }
              historyList = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);

              // Only slice if not explicitly downsampled with bucketMs
              if (!bucketMs && historyList.length > limit) {
                historyList = historyList.slice(-limit);
              }
            }
            replyTunnel({ current: currentMetric, history: historyList });
          } else if (tunnelPath === '/plugins' || tunnelPath === '/plugins/install' || tunnelPath === '/plugins/uninstall') {
            if (openPayload.method === 'POST' && tunnelPath === '/plugins/install') {
              const res = await pm2Manager.installPlugin(openPayload.body?.pluginName);
              replyTunnel(res.ok ? { success: true } : { error: res.error.message });
            } else if (openPayload.method === 'POST' && tunnelPath === '/plugins/uninstall') {
              const res = await pm2Manager.uninstallPlugin(openPayload.body?.pluginName);
              replyTunnel(res.ok ? { success: true } : { error: res.error.message });
            } else {
              const listRes = await pm2Manager.listPlugins();
              replyTunnel(listRes.ok ? listRes.value : []);
            }
          } else if (tunnelPath.match(/^\/processes\/[^/]+\/reveal-env$/)) {
            const match = tunnelPath.match(/^\/processes\/([^/]+)\/reveal-env$/);
            const target = match && match[1] ? decodeURIComponent(match[1]) : '';
            const describeRes = await pm2Manager.describeProcess(target);
            const key = openPayload.body?.key;
            const envObj = describeRes.ok ? describeRes.value?.env : undefined;
            const value =
              envObj && typeof key === 'string' && Object.hasOwn(envObj, key)
                ? envObj[key]
                : undefined;
            replyTunnel({ value });
          } else if (tunnelPath.match(/^\/processes\/[^/]+\/env$/)) {
            const match = tunnelPath.match(/^\/processes\/([^/]+)\/env$/);
            const target = match && match[1] ? decodeURIComponent(match[1]) : '';
            const describeRes = await pm2Manager.describeProcess(target);
            const maskedEnv: Record<string, string> = {};
            if (describeRes.ok && describeRes.value?.env) {
              for (const k of Object.keys(describeRes.value.env)) {
                maskedEnv[k] = '••••••••';
              }
            }
            replyTunnel({ env: maskedEnv });
          } else if (tunnelPath === '/deploy/app') {
            if (!deployEngine) {
              replyTunnel({ ok: false, error: { message: 'DeployEngine not configured' } });
            } else if (!openPayload.body?.app) {
              replyTunnel({ ok: false, error: { message: 'Missing app configuration payload' } });
            } else {
              const deployOpts = openPayload.body?.options || {
                branch: openPayload.body?.branch,
                commitHash: openPayload.body?.commitHash,
                triggerType: openPayload.body?.triggerType,
                triggeredByUsername: openPayload.body?.triggeredByUsername,
              };
              const depRes = await deployEngine.deployApp(openPayload.body.app, deployOpts);
              replyTunnel(depRes);
            }
          } else if (tunnelPath === '/deploy/rollback') {
            if (!deployEngine) {
              replyTunnel({ ok: false, error: { message: 'DeployEngine not configured' } });
            } else if (!openPayload.body?.app || !openPayload.body?.releaseId) {
              replyTunnel({ ok: false, error: { message: 'Missing app or releaseId payload' } });
            } else {
              const rollbackRes = await deployEngine.rollbackApp(
                openPayload.body.app,
                openPayload.body.releaseId,
                { triggeredByUsername: openPayload.body.triggeredByUsername },
              );
              replyTunnel(rollbackRes);
            }
          } else if (tunnelPath === '/deploy/delete') {
            if (!deployEngine) {
              replyTunnel({ ok: false, error: { message: 'DeployEngine not configured' } });
            } else if (!openPayload.body?.appId) {
              replyTunnel({ ok: false, error: { message: 'Missing appId payload' } });
            } else {
              const delRes = await deployEngine.deleteApp(
                openPayload.body.appId,
                openPayload.body.processName,
              );
              replyTunnel(delRes);
            }
          } else {
            replyTunnel({ error: `Unsupported tunnel path: ${tunnelPath}` });
          }
          break;
        }
      }
    } catch (error) {
      logger?.error('Failed to handle Master WS message', error);
    }
  };

  const startHeartbeat = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      send({
        id: crypto.randomUUID(),
        type: WSMessageType.HEARTBEAT_PING,
        payload: { timestamp: Date.now() },
        timestamp: Date.now(),
      });
    }, 15000);
    heartbeatTimer.unref();
  };

  const connect = () => {
    if (isClosedExplicitly) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      ws.removeAllListeners();
      ws.terminate();
      ws = null;
    }

    try {
      const url = `${masterWsUrl.replace(/^http/, 'ws')}/api/v1/agent/connect`;
      logger?.info(`Attempting connection to Master WS: ${url}`);
      const currentWs = new WebSocket(url);
      ws = currentWs;

      currentWs.on('open', () => {
        if (ws !== currentWs) return;
        logger?.info('Connected to Master WebSocket endpoint');
        reconnectAttempts = 0;
        sessionKey = null;
        pendingSessionKey = null;
        onStatusChange?.('connected');

        // Send Handshake Init
        const keyPairRes = agentMetaRepo.getKeyPair();
        if (keyPairRes.ok && keyPairRes.value) {
          let detectedIp = ipAddress;
          if (!detectedIp || detectedIp === '127.0.0.1' || detectedIp === 'localhost') {
            try {
              const ifaces = os.networkInterfaces();
              for (const name of Object.keys(ifaces)) {
                for (const iface of ifaces[name] || []) {
                  if (iface.family === 'IPv4' && !iface.internal) {
                    detectedIp = iface.address;
                    break;
                  }
                }
                if (detectedIp && detectedIp !== '127.0.0.1') break;
              }
            } catch {
              // fallback
            }
          }

          const initPayload: HandshakeInitPayload = {
            agentId,
            publicKey: keyPairRes.value.publicKey,
            hostname,
            ipAddress: detectedIp || '127.0.0.1',
            version: APP_VERSION,
            port,
            joinToken,
            cpuCores: os.cpus()?.length || 1,
          };
          send({
            id: crypto.randomUUID(),
            type: WSMessageType.AGENT_HANDSHAKE_INIT,
            payload: initPayload,
            timestamp: Date.now(),
          });
        }
      });

      currentWs.on('message', (data) => {
        handleMessage(data.toString());
      });

      currentWs.on('close', () => {
        if (ws !== currentWs) return;
        enrolled = false;
        sessionKey = null;
        pendingSessionKey = null;
        onStatusChange?.('disconnected');
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }

        if (!isClosedExplicitly) {
          reconnectAttempts++;
          const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30000);
          logger?.warn(
            `Disconnected from Master. Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`,
          );
          reconnectTimer = setTimeout(connect, delay);
          reconnectTimer.unref();
        }
      });

      currentWs.on('error', (err) => {
        logger?.error('Master WebSocket client error', err);
      });
    } catch (error) {
      logger?.error('Error creating WebSocket connection to Master', error);
    }
  };

  const disconnect = () => {
    isClosedExplicitly = true;
    enrolled = false;
    sessionKey = null;
    pendingSessionKey = null;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (ws) {
      ws.close();
      ws = null;
    }
  };

  const sendMetrics = (frame: MetricFrame) => {
    if (enrolled && sessionKey) {
      send({
        id: crypto.randomUUID(),
        type: WSMessageType.METRICS_FRAME,
        payload: frame,
        timestamp: Date.now(),
      });
    }
  };

  const sendCrashEvent = (crash: CrashEvent) => {
    if (!enrolled || !sessionKey) return;
    send({
      id: crypto.randomUUID(),
      type: WSMessageType.PROCESS_CRASH_EVENT,
      payload: crash,
      timestamp: Date.now(),
    });
  };

  const sendErrorTrace = (trace: ErrorTraceItem) => {
    if (!enrolled || !sessionKey) return;
    send({
      id: crypto.randomUUID(),
      type: WSMessageType.ERROR_TRACE_EVENT,
      payload: trace,
      timestamp: Date.now(),
    });
  };

  const isConnected = () => ws !== null && ws.readyState === WebSocket.OPEN;

  return {
    connect,
    disconnect,
    sendMetrics,
    sendCrashEvent,
    sendErrorTrace,
    isConnected,
  };
};
