import crypto from 'node:crypto';
import {
  NodeState,
  NodeStatus,
  ConnectivityMode,
  Result,
  ok,
  err,
  createAppError,
  generateChallenge,
  generateX25519KeyPair,
  deriveRelaySessionKey,
  signData,
  verifyData,
  Ed25519KeyPair,
  HandshakeInitPayload,
  HandshakeChallengePayload,
  HandshakeAckPayload,
  transitionEnrollmentState,
  APP_VERSION,
} from '@pm2-webui/shared';
import { NodesRepo } from '../db/repos/nodesRepo.js';
import { AuditRepo } from '../db/repos/auditRepo.js';

export interface NodeRegistryDeps {
  readonly nodesRepo: NodesRepo;
  readonly auditRepo: AuditRepo;
  readonly masterKeyPair: Ed25519KeyPair;
  readonly joinToken?: string;
  readonly logger?: {
    readonly info: (msg: string, ...args: unknown[]) => void;
    readonly warn: (msg: string, ...args: unknown[]) => void;
    readonly error: (msg: string, ...args: unknown[]) => void;
  };
}

interface PendingChallenge {
  readonly agentId: string;
  readonly publicKey: string;
  readonly challenge: string;
  readonly masterEcdhPublicKey: string;
  readonly masterEcdhPrivateKey: string;
  readonly expiresAt: number;
  readonly existingNodeUpdate?: {
    readonly hostname: string;
    readonly ipAddress: string;
    readonly port: number;
    readonly version: string;
    readonly cpuCores?: number;
    readonly isValidJoinToken: boolean;
  };
}

export interface NodeRegistry {
  readonly initiateHandshake: (init: HandshakeInitPayload) => Result<HandshakeChallengePayload>;
  readonly verifyHandshakeResponse: (options: {
    readonly agentId: string;
    readonly signature: string;
    readonly timestamp: number;
    readonly ecdhPublicKey?: string;
  }) => Result<HandshakeAckPayload>;
  readonly consumeSessionKey: (agentId: string) => Buffer | null;
  readonly approveNode: (nodeId: string, adminUserId: string, ipAddress: string) => Result<void>;
  readonly rejectNode: (
    nodeId: string,
    adminUserId: string,
    reason: string,
    ipAddress: string,
  ) => Result<void>;
  readonly revokeNode: (
    nodeId: string,
    adminUserId: string,
    reason: string,
    ipAddress: string,
  ) => Result<void>;
  readonly deleteNode: (nodeId: string, adminUserId: string, ipAddress: string) => Result<void>;
  readonly handleNodeDisconnect: (nodeId: string) => Result<void>;
  readonly recordHeartbeat: (nodeId: string) => Result<void>;
  readonly listNodes: (filters?: {
    status?: NodeStatus;
  }) => Result<readonly NodeState[]>;
  readonly getNode: (nodeId: string) => Result<NodeState | null>;
}

export const createNodeRegistry = (deps: NodeRegistryDeps): NodeRegistry => {
  const { nodesRepo, auditRepo, masterKeyPair, logger } = deps;
  const clusterJoinToken =
    deps.joinToken || process.env.CLUSTER_JOIN_TOKEN || process.env.JOIN_TOKEN;

  // In-memory challenge store (60s TTL) & negotiated E2EE session keys per handshake (60s TTL)
  const activeChallenges = new Map<string, PendingChallenge>();
  const activeSessionKeys = new Map<string, { readonly key: Buffer; readonly expiresAt: number }>();

  const pruneExpired = (now: number) => {
    for (const [id, entry] of activeChallenges.entries()) {
      if (entry.expiresAt <= now) activeChallenges.delete(id);
    }
    for (const [id, entry] of activeSessionKeys.entries()) {
      if (entry.expiresAt <= now) activeSessionKeys.delete(id);
    }
  };

  const initiateHandshake = (init: HandshakeInitPayload): Result<HandshakeChallengePayload> => {
    const now = Date.now();
    pruneExpired(now);

    const challenge = generateChallenge(32);
    const masterEcdh = generateX25519KeyPair();
    const expiresAt = now + 60_000;

    // Check if node exists so we pin its registered publicKey on reconnect
    const existingRes = nodesRepo.findById(init.agentId);
    const existingNode = existingRes.ok ? existingRes.value : null;
    const pinnedPublicKey = existingNode ? existingNode.publicKey : init.publicKey;

    let isValidJoinToken = false;
    if (
      clusterJoinToken &&
      typeof clusterJoinToken === 'string' &&
      clusterJoinToken.length > 0 &&
      init.joinToken
    ) {
      const providedBuf = Buffer.from(init.joinToken, 'utf8');
      const expectedBuf = Buffer.from(clusterJoinToken, 'utf8');
      isValidJoinToken =
        providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf);
    }

    activeChallenges.set(init.agentId, {
      agentId: init.agentId,
      publicKey: pinnedPublicKey,
      challenge,
      masterEcdhPublicKey: masterEcdh.publicKey,
      masterEcdhPrivateKey: masterEcdh.privateKey,
      expiresAt,
      existingNodeUpdate: existingNode
        ? {
            hostname: init.hostname,
            ipAddress: init.ipAddress ?? existingNode.ipAddress,
            port: init.port,
            version: init.version || existingNode.version || APP_VERSION,
            cpuCores: init.cpuCores ?? existingNode.cpuCores,
            isValidJoinToken,
          }
        : undefined,
    });

    const initialStatus: NodeStatus = isValidJoinToken ? 'online' : 'pending';
    const connectivityMode: ConnectivityMode = 'relay';

    if (existingRes.ok && !existingNode) {
      // Only create brand-new nodes before verification; existing nodes wait until signature passes
      const newNode: NodeState = {
        id: init.agentId,
        hostname: init.hostname,
        ipAddress: init.ipAddress ?? '127.0.0.1',
        port: init.port,
        publicKey: init.publicKey,
        connectivityMode,
        status: initialStatus,
        version: init.version || APP_VERSION,
        enrolledAt: now,
        lastSeenAt: now,
        cpuCores: init.cpuCores,
      };
      nodesRepo.create(newNode);

      if (isValidJoinToken) {
        logger?.info?.(
          `Node ${init.agentId} (${init.hostname}) auto-enrolled via valid cluster join token`,
        );
        auditRepo.insert({
          userId: 'system:join-token',
          nodeId: init.agentId,
          action: 'node:auto_enroll',
          status: 'success',
          ipAddress: init.ipAddress ?? '127.0.0.1',
          detailsJson: JSON.stringify({
            hostname: init.hostname,
            reason: 'Valid cluster join token presented',
          }),
        });
      }
    }

    const masterSigRes = signData(
      `${challenge}:${masterEcdh.publicKey}`,
      masterKeyPair.privateKey,
    );
    return ok({
      challenge,
      masterPublicKey: masterKeyPair.publicKey,
      ecdhPublicKey: masterEcdh.publicKey,
      masterSignature: masterSigRes.ok ? masterSigRes.value : undefined,
    });
  };

  const verifyHandshakeResponse = (options: {
    readonly agentId: string;
    readonly signature: string;
    readonly timestamp: number;
    readonly ecdhPublicKey?: string;
  }): Result<HandshakeAckPayload> => {
    const { agentId, signature, timestamp, ecdhPublicKey } = options;

    const pending = activeChallenges.get(agentId);
    if (!pending) {
      return err(createAppError('UNAUTHORIZED', 'No active handshake challenge for agent'));
    }

    if (Date.now() > pending.expiresAt) {
      activeChallenges.delete(agentId);
      return err(createAppError('UNAUTHORIZED', 'Handshake challenge expired'));
    }

    // Replay attack protection: timestamp must be within 60s
    if (Math.abs(Date.now() - timestamp) > 60_000) {
      activeChallenges.delete(agentId);
      return err(createAppError('UNAUTHORIZED', 'Handshake timestamp drift exceeds 60s'));
    }

    const payloadToVerify = ecdhPublicKey
      ? `${pending.challenge}:${timestamp}:${ecdhPublicKey}:${pending.masterEcdhPublicKey}`
      : `${pending.challenge}:${timestamp}`;
    const isValid = verifyData(payloadToVerify, signature, pending.publicKey);
    activeChallenges.delete(agentId);

    if (!isValid) {
      logger?.warn?.(`Invalid handshake signature for agent ${agentId}`);
      return err(createAppError('UNAUTHORIZED', 'Invalid cryptographic signature'));
    }

    const nodeRes = nodesRepo.findById(agentId);
    if (!nodeRes.ok || !nodeRes.value) {
      return err(createAppError('NOT_FOUND', 'Node not registered'));
    }

    const node = nodeRes.value;
    if (node.status === 'revoked' || node.status === 'rejected') {
      return err(createAppError('FORBIDDEN', `Node is ${node.status}`));
    }

    // Apply existing-node metadata updates and join-token auto-approval only after signature verification
    let finalStatus = node.status;
    if (pending.existingNodeUpdate) {
      const upd = pending.existingNodeUpdate;
      const autoApprove = node.status === 'pending' && upd.isValidJoinToken;
      finalStatus = autoApprove ? 'online' : node.status;
      nodesRepo.create({
        id: agentId,
        hostname: upd.hostname,
        ipAddress: upd.ipAddress,
        port: upd.port,
        publicKey: node.publicKey,
        connectivityMode: 'relay',
        status: finalStatus,
        version: upd.version,
        enrolledAt: node.enrolledAt,
        lastSeenAt: Date.now(),
        cpuCores: upd.cpuCores,
      });
      if (autoApprove) {
        logger?.info?.(
          `Pending node ${agentId} (${upd.hostname}) auto-approved via valid cluster join token`,
        );
        auditRepo.insert({
          userId: 'system:join-token',
          nodeId: agentId,
          action: 'node:auto_enroll',
          status: 'success',
          ipAddress: upd.ipAddress,
          detailsJson: JSON.stringify({
            hostname: upd.hostname,
            reason: 'Pending node authenticated with valid cluster join token',
          }),
        });
      }
    }

    if (finalStatus === 'online' || finalStatus === 'offline') {
      nodesRepo.updateStatus(agentId, 'online');
      finalStatus = 'online';
    }

    if (finalStatus === 'online' && ecdhPublicKey) {
      const sessionKey = deriveRelaySessionKey(
        pending.masterEcdhPrivateKey,
        ecdhPublicKey,
        pending.challenge,
      );
      activeSessionKeys.set(agentId, { key: sessionKey, expiresAt: Date.now() + 60_000 });
    }

    return ok({
      status: finalStatus,
      masterVersion: APP_VERSION,
      serverTime: Date.now(),
    });
  };

  const consumeSessionKey = (agentId: string): Buffer | null => {
    const entry = activeSessionKeys.get(agentId);
    if (!entry) return null;
    activeSessionKeys.delete(agentId);
    return entry.expiresAt > Date.now() ? entry.key : null;
  };

  const approveNode = (nodeId: string, adminUserId: string, ipAddress: string): Result<void> => {
    const nodeRes = nodesRepo.findById(nodeId);
    if (!nodeRes.ok || !nodeRes.value) {
      return err(createAppError('NOT_FOUND', 'Node not found'));
    }

    const transitionRes = transitionEnrollmentState(nodeRes.value.status, {
      type: 'ADMIN_APPROVE',
      userId: adminUserId,
    });
    if (!transitionRes.ok || transitionRes.value === 'unregistered') {
      return transitionRes.ok
        ? err(createAppError('VALIDATION_ERROR', 'Cannot transition node to unregistered'))
        : transitionRes;
    }

    nodesRepo.updateStatus(nodeId, transitionRes.value);

    auditRepo.insert({
      userId: adminUserId,
      nodeId,
      action: 'node:approve',
      status: 'success',
      ipAddress,
      detailsJson: JSON.stringify({ nodeId }),
    });

    return ok(undefined);
  };

  const rejectNode = (
    nodeId: string,
    adminUserId: string,
    reason: string,
    ipAddress: string,
  ): Result<void> => {
    nodesRepo.updateStatus(nodeId, 'rejected');

    auditRepo.insert({
      userId: adminUserId,
      nodeId,
      action: 'node:reject',
      status: 'success',
      ipAddress,
      detailsJson: JSON.stringify({ nodeId, reason }),
    });

    return ok(undefined);
  };

  const revokeNode = (
    nodeId: string,
    adminUserId: string,
    reason: string,
    ipAddress: string,
  ): Result<void> => {
    nodesRepo.updateStatus(nodeId, 'revoked');

    auditRepo.insert({
      userId: adminUserId,
      nodeId,
      action: 'node:revoke',
      status: 'success',
      ipAddress,
      detailsJson: JSON.stringify({ nodeId, reason }),
    });

    return ok(undefined);
  };

  const deleteNode = (
    nodeId: string,
    adminUserId: string,
    ipAddress: string,
  ): Result<void> => {
    const deleteRes = nodesRepo.deleteNode(nodeId);
    if (!deleteRes.ok) return deleteRes;

    auditRepo.insert({
      userId: adminUserId,
      nodeId,
      action: 'node:delete',
      status: 'success',
      ipAddress,
      detailsJson: JSON.stringify({ nodeId }),
    });

    return ok(undefined);
  };

  const handleNodeDisconnect = (nodeId: string): Result<void> => {
    const nodeRes = nodesRepo.findById(nodeId);
    if (nodeRes.ok && nodeRes.value && nodeRes.value.status === 'online') {
      nodesRepo.updateStatus(nodeId, 'offline');
    }
    return ok(undefined);
  };

  const recordHeartbeat = (nodeId: string): Result<void> => {
    return nodesRepo.updateLastSeen(nodeId, Date.now());
  };

  const listNodes = (filters?: {
    status?: NodeStatus;
  }): Result<readonly NodeState[]> => {
    return nodesRepo.list(filters);
  };

  const getNode = (nodeId: string): Result<NodeState | null> => {
    return nodesRepo.findById(nodeId);
  };

  return {
    initiateHandshake,
    verifyHandshakeResponse,
    consumeSessionKey,
    approveNode,
    rejectNode,
    revokeNode,
    deleteNode,
    handleNodeDisconnect,
    recordHeartbeat,
    listNodes,
    getNode,
  };
};
