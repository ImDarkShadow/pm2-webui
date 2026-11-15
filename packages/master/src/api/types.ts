import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PermissionAction } from '@pm2-webui/shared';
import {
  AuthService,
  JwtUserPayload,
  TwoFactorService,
  SessionService,
  ApiTokenService,
  LockoutService,
  SecurityAuditService,
} from '../security/index.js';
import { UsersRepo } from '../db/repos/usersRepo.js';
import { NodeRegistry } from '../registry/index.js';
import { RelayProxyEngine } from '../relay/index.js';
import { AuditRepo } from '../db/repos/auditRepo.js';
import { SettingsRepo } from '../db/repos/settingsRepo.js';
import { GitAppsRepo } from '../db/repos/gitAppsRepo.js';
import { DeploymentsRepo } from '../db/repos/deploymentsRepo.js';
import { NotificationEngine } from '../notifications/index.js';
import { AgentCore } from '@pm2-webui/agent-core';
import { SSEBroadcastManager } from '../observability/sseManager.js';

export interface ApiRoutesDeps {
  readonly authService: AuthService;
  readonly twoFactorService: TwoFactorService;
  readonly sessionService: SessionService;
  readonly apiTokenService: ApiTokenService;
  readonly lockoutService: LockoutService;
  readonly securityAuditService: SecurityAuditService;
  readonly usersRepo: UsersRepo;
  readonly nodeRegistry: NodeRegistry;
  readonly relayProxy: RelayProxyEngine;
  readonly auditRepo: AuditRepo;
  readonly settingsRepo: SettingsRepo;
  readonly gitAppsRepo: GitAppsRepo;
  readonly deploymentsRepo: DeploymentsRepo;
  readonly localAgentCore: AgentCore;
  readonly notificationEngine?: NotificationEngine;
  readonly sseBroadcastManager?: SSEBroadcastManager;
}

export interface RequestUserContext extends JwtUserPayload {
  readonly isPat?: boolean;
  readonly patPermissions?: readonly PermissionAction[];
}

export interface ApiContext {
  readonly fastify: FastifyInstance;
  readonly deps: ApiRoutesDeps;
  readonly sseBroadcastManager: SSEBroadcastManager;
  readonly ticketStore: Map<string, { userId: string; expiresAt: number }>;
  readonly authenticate: (
    req: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<RequestUserContext | null>;
  readonly isAuthorized: (
    user: RequestUserContext,
    action: PermissionAction,
    targetScope?: any,
  ) => boolean;
  readonly authorizeUser: (
    req: FastifyRequest,
    reply: FastifyReply,
    action?: PermissionAction,
    targetScope?: any,
  ) => Promise<RequestUserContext | null>;
  readonly setRefreshTokenCookie: (
    reply: FastifyReply,
    token: string,
    req?: FastifyRequest,
  ) => void;
  readonly serveInstallScript: (req: FastifyRequest, reply: FastifyReply) => Promise<any>;
}
