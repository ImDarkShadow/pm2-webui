import { WebSocket } from 'ws';
import crypto from 'node:crypto';
import {
  WSMessage,
  WSMessageType,
  MetricFrame,
  CrashEvent,
  ErrorTraceItem,
  Result,
  ok,
  err,
  createAppError,
  encryptWithKey,
  decryptWithKey,
} from '@pm2-webui/shared';
import { NodeRegistry } from '../registry/index.js';

export interface RelayProxyDeps {
  readonly nodeRegistry: NodeRegistry;
  readonly onCrashEvent?: (agentId: string, crash: CrashEvent) => void;
  readonly onErrorTraceEvent?: (agentId: string, trace: ErrorTraceItem) => void;
  readonly onMetricsFrame?: (agentId: string, frame: MetricFrame) => void;
  readonly logger?: {
    readonly info: (msg: string, ...args: unknown[]) => void;
    readonly warn: (msg: string, ...args: unknown[]) => void;
    readonly error: (msg: string, ...args: unknown[]) => void;
  };
}

interface ActiveAgentConnection {
  readonly agentId: string;
  readonly socket: WebSocket;
  readonly sessionKey?: Buffer;
  lastHeartbeat: number;
  lastDbHeartbeatAt: number;
}

interface PendingCommand<T> {
  readonly id: string;
  readonly agentId: string;
  readonly resolve: (res: Result<T>) => void;
  readonly timeoutTimer: NodeJS.Timeout;
}

export interface RelayProxyEngine {
  readonly registerAgentSocket: (agentId: string, socket: WebSocket, sessionKey?: Buffer) => void;
  readonly removeAgentSocket: (agentId: string, socket?: WebSocket, clearMetrics?: boolean) => void;
  readonly handleAgentMessage: (agentId: string, rawMessage: string) => void;
  readonly sendCommandToAgent: <T = unknown>(
    agentId: string,
    type: WSMessageType,
    payload: unknown,
    timeoutMs?: number,
  ) => Promise<Result<T>>;
  readonly executeTunnelRequest: (
    agentId: string,
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    body?: unknown,
    timeoutMs?: number,
  ) => Promise<Result<any>>;
  readonly getLatestMetricsForNode: (nodeId: string) => MetricFrame | null;
  readonly isAgentConnected: (nodeId: string) => boolean;
  readonly stop: () => void;
}

export const createRelayProxyEngine = (deps: RelayProxyDeps): RelayProxyEngine => {
  const { nodeRegistry, onCrashEvent, onErrorTraceEvent, onMetricsFrame, logger } = deps;

  const agentSockets = new Map<string, ActiveAgentConnection>();
  const pendingCommands = new Map<string, PendingCommand<any>>();
  const latestMetrics = new Map<string, MetricFrame>();

  const DB_HEARTBEAT_FLUSH_MS = 30_000;
  const STALE_AGENT_TIMEOUT_MS = 60_000;
  const reaperInterval = setInterval(() => {
    const now = Date.now();
    const cutoff = now - STALE_AGENT_TIMEOUT_MS;
    for (const [agentId, conn] of agentSockets.entries()) {
      if (conn.lastHeartbeat < cutoff || conn.socket.readyState !== WebSocket.OPEN) {
        logger?.warn(`Reaping stale agent socket ${agentId}`);
        try {
          conn.socket.terminate();
        } catch {}
        removeAgentSocket(agentId, conn.socket);
      } else if (now - conn.lastDbHeartbeatAt >= DB_HEARTBEAT_FLUSH_MS) {
        conn.lastDbHeartbeatAt = now;
        nodeRegistry.recordHeartbeat(agentId);
      }
    }
  }, 30_000);
  reaperInterval.unref();

  const registerAgentSocket = (agentId: string, socket: WebSocket, sessionKey?: Buffer): void => {
    const previous = agentSockets.get(agentId);
    if (previous && previous.socket !== socket) {
      try {
        previous.socket.terminate();
      } catch {
        // ignore close error on superseded socket
      }
    }
    const now = Date.now();
    agentSockets.set(agentId, {
      agentId,
      socket,
      sessionKey,
      lastHeartbeat: now,
      lastDbHeartbeatAt: now,
    });
    logger?.info(
      `Agent ${agentId} control socket registered in Relay Proxy (${sessionKey ? 'E2EE AES-256-GCM' : 'plaintext'})`,
    );
  };

  const sendWsMessage = (conn: ActiveAgentConnection, msg: WSMessage): void => {
    if (conn.socket.readyState !== WebSocket.OPEN) return;
    if (conn.sessionKey) {
      const envelope: WSMessage<string> = {
        id: msg.id,
        type: WSMessageType.ENCRYPTED_ENVELOPE,
        payload: encryptWithKey(JSON.stringify(msg), conn.sessionKey),
        timestamp: Date.now(),
      };
      conn.socket.send(JSON.stringify(envelope));
    } else {
      conn.socket.send(JSON.stringify(msg));
    }
  };

  const removeAgentSocket = (agentId: string, socket?: WebSocket, clearMetrics = false): void => {
    const existing = agentSockets.get(agentId);
    if (socket && existing && existing.socket !== socket) {
      return;
    }
    agentSockets.delete(agentId);
    if (clearMetrics) {
      latestMetrics.delete(agentId);
    }
    for (const [id, pending] of pendingCommands.entries()) {
      if (pending.agentId === agentId) {
        clearTimeout(pending.timeoutTimer);
        pendingCommands.delete(id);
        pending.resolve(err(createAppError('NETWORK_ERROR', `Agent ${agentId} disconnected`)));
      }
    }
    nodeRegistry.handleNodeDisconnect(agentId);
    logger?.info(`Agent ${agentId} control socket removed from Relay Proxy`);
  };

  const isAgentConnected = (nodeId: string): boolean => {
    const conn = agentSockets.get(nodeId);
    return conn !== undefined && conn.socket.readyState === WebSocket.OPEN;
  };

  const handleAgentMessage = (agentId: string, rawMessage: string): void => {
    try {
      const outer = JSON.parse(rawMessage) as WSMessage<any>;
      const conn = agentSockets.get(agentId);

      let msg = outer;
      if (conn?.sessionKey) {
        if (outer.type !== WSMessageType.ENCRYPTED_ENVELOPE || typeof outer.payload !== 'string') {
          logger?.warn(`Rejected unencrypted frame (${outer.type}) on E2EE session for agent ${agentId}`);
          return;
        }
        msg = JSON.parse(decryptWithKey(outer.payload, conn.sessionKey)) as WSMessage<any>;
      }

      const touchHeartbeat = () => {
        const now = Date.now();
        if (conn) {
          conn.lastHeartbeat = now;
          if (now - conn.lastDbHeartbeatAt >= DB_HEARTBEAT_FLUSH_MS) {
            conn.lastDbHeartbeatAt = now;
            nodeRegistry.recordHeartbeat(agentId);
          }
        } else {
          nodeRegistry.recordHeartbeat(agentId);
        }
      };

      switch (msg.type) {
        case WSMessageType.HEARTBEAT_PING: {
          touchHeartbeat();
          if (conn && conn.socket.readyState === WebSocket.OPEN) {
            sendWsMessage(conn, {
              id: msg.id,
              type: WSMessageType.HEARTBEAT_PONG,
              payload: { timestamp: Date.now() },
              timestamp: Date.now(),
            });
          }
          break;
        }

        case WSMessageType.METRICS_FRAME: {
          const frame = msg.payload as MetricFrame;
          latestMetrics.set(agentId, frame);
          touchHeartbeat();
          onMetricsFrame?.(agentId, frame);
          break;
        }

        case WSMessageType.PROCESS_CRASH_EVENT: {
          touchHeartbeat();
          const crash = msg.payload as CrashEvent;
          onCrashEvent?.(agentId, crash);
          break;
        }

        case WSMessageType.ERROR_TRACE_EVENT: {
          touchHeartbeat();
          const trace = msg.payload as ErrorTraceItem;
          onErrorTraceEvent?.(agentId, trace);
          break;
        }

        case WSMessageType.PROCESS_ACTION_RES:
        case WSMessageType.RELAY_TUNNEL_DATA: {
          const pending = pendingCommands.get(msg.id);
          if (pending) {
            clearTimeout(pending.timeoutTimer);
            pendingCommands.delete(msg.id);

            if (msg.type === WSMessageType.PROCESS_ACTION_RES) {
              const resPayload = msg.payload as {
                success?: boolean;
                ok?: boolean;
                error?: string | { message?: string };
                deployment?: any;
              };
              const isSuccess =
                resPayload.success !== false &&
                (resPayload.success === true || resPayload.ok === true || !resPayload.error);
              if (isSuccess) {
                pending.resolve(ok(resPayload.deployment || undefined));
              } else {
                const errMsg =
                  typeof resPayload.error === 'string'
                    ? resPayload.error
                    : resPayload.error?.message || 'Process action failed';
                pending.resolve(err(createAppError('PM2_ERROR', errMsg)));
              }
            } else if (msg.type === WSMessageType.RELAY_TUNNEL_DATA) {
              const dataPayload = msg.payload as { chunk: string };
              try {
                const parsed = JSON.parse(dataPayload.chunk);
                pending.resolve(ok(parsed));
              } catch {
                pending.resolve(ok(dataPayload.chunk));
              }
            }
          }
          break;
        }
      }
    } catch (error) {
      logger?.error(`Failed to parse message from agent ${agentId}`, error);
    }
  };

  const sendCommandToAgent = <T = unknown>(
    agentId: string,
    type: WSMessageType,
    payload: unknown,
    timeoutMs = 15_000,
  ): Promise<Result<T>> => {
    const conn = agentSockets.get(agentId);
    if (!conn || conn.socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve(
        err(createAppError('NETWORK_ERROR', `Agent ${agentId} is offline or unreachable`)),
      );
    }

    const correlationId = crypto.randomUUID();

    return new Promise((resolve) => {
      const timeoutTimer = setTimeout(() => {
        pendingCommands.delete(correlationId);
        resolve(err(createAppError('TIMEOUT', `Command ${type} timed out after ${timeoutMs}ms`)));
      }, timeoutMs);

      pendingCommands.set(correlationId, {
        id: correlationId,
        agentId,
        resolve,
        timeoutTimer,
      });

      const message: WSMessage = {
        id: correlationId,
        type,
        payload,
        timestamp: Date.now(),
      };

      try {
        sendWsMessage(conn, message);
      } catch (sendError: any) {
        clearTimeout(timeoutTimer);
        pendingCommands.delete(correlationId);
        resolve(
          err(createAppError('NETWORK_ERROR', sendError?.message || 'Failed to send command to agent')),
        );
      }
    });
  };

  const executeTunnelRequest = async (
    agentId: string,
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<Result<any>> => {
    return sendCommandToAgent(
      agentId,
      WSMessageType.RELAY_TUNNEL_OPEN,
      {
        tunnelId: crypto.randomUUID(),
        path,
        method,
        body,
      },
      timeoutMs,
    );
  };

  const getLatestMetricsForNode = (nodeId: string): MetricFrame | null => {
    return latestMetrics.get(nodeId) || null;
  };

  const stop = (): void => {
    clearInterval(reaperInterval);
    for (const [id, pending] of pendingCommands.entries()) {
      clearTimeout(pending.timeoutTimer);
      pending.resolve(err(createAppError('NETWORK_ERROR', 'Relay proxy stopped')));
      pendingCommands.delete(id);
    }
    agentSockets.clear();
  };

  return {
    registerAgentSocket,
    removeAgentSocket,
    handleAgentMessage,
    sendCommandToAgent,
    executeTunnelRequest,
    getLatestMetricsForNode,
    isAgentConnected,
    stop,
  };
};
