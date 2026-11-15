import crypto from 'node:crypto';
import { FastifyRequest, FastifyReply } from 'fastify';
import {
  LoginRequestSchema,
  RefreshTokenRequestSchema,
  ChangePasswordSchema,
  Verify2FASchema,
  Enable2FASchema,
  Disable2FASchema,
  CreateApiTokenSchema,
  CreateUserSchema,
  UpdateUserRoleSchema,
  PermissionAction,
} from '@pm2-webui/shared';
import { ApiContext } from '../types.js';

export const registerAuthRoutes = (ctx: ApiContext): void => {
  const { fastify, authenticate, authorizeUser, isAuthorized, setRefreshTokenCookie } = ctx;
  const {
    authService,
    twoFactorService,
    sessionService,
    apiTokenService,
    usersRepo,
    securityAuditService,
  } = ctx.deps;

  const authRateLimit = {
    rateLimit: {
      max: process.env.NODE_ENV === 'test' ? 200 : 15,
      timeWindow: '1 minute',
    },
  };

  // 1. Auth & 2FA Endpoints
  fastify.post('/api/v1/auth/login', { config: authRateLimit }, async (req, reply) => {
    const parsed = LoginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const loginRes = await authService.login(
      parsed.data.username,
      parsed.data.password,
      req.ip,
      req.headers['user-agent'],
    );

    if (!loginRes.ok) {
      return reply.status(401).send({ code: loginRes.error.code, message: loginRes.error.message });
    }

    if ('refreshToken' in loginRes.value && loginRes.value.refreshToken) {
      setRefreshTokenCookie(reply, loginRes.value.refreshToken, req);
    }

    return reply.send(loginRes.value);
  });

  fastify.post('/api/v1/auth/2fa/verify', { config: authRateLimit }, async (req, reply) => {
    const parsed = Verify2FASchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const verifyRes = await authService.verify2FALogin(
      parsed.data.tempToken,
      parsed.data.code,
      req.ip,
      req.headers['user-agent'],
    );

    if (!verifyRes.ok) {
      return reply
        .status(401)
        .send({ code: verifyRes.error.code, message: verifyRes.error.message });
    }

    if (verifyRes.value.refreshToken) {
      setRefreshTokenCookie(reply, verifyRes.value.refreshToken, req);
    }

    return reply.send(verifyRes.value);
  });

  fastify.post('/api/v1/auth/refresh', async (req, reply) => {
    const origin = req.headers.origin || req.headers.referer;
    if (origin) {
      try {
        const originUrl = new URL(origin);
        const host = req.headers.host || '';
        const isDevLocalhost =
          process.env.NODE_ENV !== 'production' &&
          (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1');
        if (!isDevLocalhost && originUrl.host !== host) {
          return reply.status(403).send({ code: 'CSRF_DETECTED', message: 'Cross-origin refresh forbidden' });
        }
      } catch {
        return reply.status(403).send({ code: 'INVALID_ORIGIN', message: 'Invalid origin header' });
      }
    }

    const parsed = RefreshTokenRequestSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const tokenFromCookie = (req.cookies as Record<string, string> | undefined)?.pm2_refresh_token;
    const tokenFromBody = parsed.data.refreshToken;
    const refreshToken = tokenFromCookie || tokenFromBody;

    if (!refreshToken) {
      return reply
        .status(401)
        .send({ code: 'UNAUTHORIZED', message: 'No refresh token provided in cookie or payload' });
    }

    const refreshRes = await authService.refresh(
      refreshToken,
      req.ip,
      req.headers['user-agent'],
    );

    if (!refreshRes.ok) {
      return reply
        .status(401)
        .send({ code: refreshRes.error.code, message: refreshRes.error.message });
    }

    if (refreshRes.value.refreshToken) {
      setRefreshTokenCookie(reply, refreshRes.value.refreshToken, req);
    }

    return reply.send(refreshRes.value);
  });

  fastify.post('/api/v1/auth/logout', async (req, reply) => {
    const cookieToken = (req.cookies as Record<string, string> | undefined)?.pm2_refresh_token;
    reply.clearCookie('pm2_refresh_token', { path: '/api/v1/auth' });
    const cookieSessionId = cookieToken?.split(':')[0];
    const authHeader = req.headers.authorization;
    let userId: string | undefined;
    if (authHeader?.startsWith('Bearer ')) {
      const verified = authService.verifyAccessToken(authHeader.slice(7));
      if (verified.ok) userId = verified.value.id;
    }
    const bodySessionId = (req.body as any)?.sessionId;
    const sessionId = (userId && bodySessionId) ? bodySessionId : cookieSessionId;
    if (sessionId) {
      authService.logout(sessionId, userId, req.ip);
    }
    return reply.send({ success: true });
  });

  fastify.get('/api/v1/auth/me', async (req, reply) => {
    const userContext = await authenticate(req, reply);
    if (!userContext) return;

    if (userContext.isPat) {
      return reply.send({ user: userContext });
    }

    const userRes = usersRepo.findById(userContext.id);
    if (!userRes.ok || !userRes.value) {
      return reply.status(401).send({ code: 'UNAUTHORIZED', message: 'User no longer exists' });
    }

    const {
      passwordHash: _,
      twoFactorSecretEnc: __,
      failedAttempts: ___,
      lockedUntil: ____,
      ...user
    } = userRes.value;

    return reply.send({ user });
  });

  const handleChangePassword = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = await authenticate(req, reply);
    if (!user) return;

    const parsed = ChangePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const cookieToken = (req.cookies as Record<string, string> | undefined)?.pm2_refresh_token;
    const currentSessionId = cookieToken?.split(':')[0];
    const changeRes = await authService.changePassword(
      user.id,
      parsed.data.currentPassword,
      parsed.data.newPassword,
      req.ip,
      currentSessionId,
    );

    if (!changeRes.ok) {
      const statusCode = changeRes.error.code === 'UNAUTHORIZED' ? 401 : 400;
      return reply.status(statusCode).send({
        code: changeRes.error.code,
        message: changeRes.error.message,
      });
    }

    return reply.send({
      success: true,
      message: 'Password changed successfully',
      user: changeRes.value,
    });
  };

  fastify.post('/api/v1/auth/change-password', handleChangePassword);
  fastify.post('/api/v1/auth/password', handleChangePassword);

  fastify.get('/api/v1/auth/2fa/status', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const statusRes = twoFactorService.getStatus(user.id);
    if (!statusRes.ok) {
      return reply
        .status(500)
        .send({ code: statusRes.error.code, message: statusRes.error.message });
    }
    return reply.send(statusRes.value);
  });

  fastify.post('/api/v1/auth/2fa/setup', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const setupRes = twoFactorService.generateSetup(user.id, user.username);
    if (!setupRes.ok) {
      return reply.status(500).send({ code: setupRes.error.code, message: setupRes.error.message });
    }
    securityAuditService.logEvent({
      event: 'auth:2fa_setup',
      userId: user.id,
      username: user.username,
      status: 'success',
      ipAddress: req.ip,
    });
    return reply.send(setupRes.value);
  });

  fastify.post('/api/v1/auth/2fa/enable', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const parsed = Enable2FASchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }
    const enableRes = await twoFactorService.enable(
      user.id,
      parsed.data.secret,
      parsed.data.code,
      parsed.data.recoveryCodes,
    );
    if (!enableRes.ok) {
      return reply
        .status(400)
        .send({ code: enableRes.error.code, message: enableRes.error.message });
    }
    securityAuditService.logEvent({
      event: 'auth:2fa_enabled',
      userId: user.id,
      username: user.username,
      status: 'success',
      ipAddress: req.ip,
    });
    return reply.send({ success: true, message: '2FA enabled successfully' });
  });

  fastify.post('/api/v1/auth/2fa/disable', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const parsed = Disable2FASchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }
    const userWithHash = usersRepo.findById(user.id);
    if (!userWithHash.ok || !userWithHash.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'User not found' });
    }
    const validPassword = await authService.verifyPassword(
      userWithHash.value.passwordHash,
      parsed.data.password,
    );
    if (!validPassword) {
      return reply.status(401).send({ code: 'UNAUTHORIZED', message: 'Invalid password' });
    }
    const disableRes = await twoFactorService.disable(user.id);
    if (!disableRes.ok) {
      return reply
        .status(500)
        .send({ code: disableRes.error.code, message: disableRes.error.message });
    }
    securityAuditService.logEvent({
      event: 'auth:2fa_disabled',
      userId: user.id,
      username: user.username,
      status: 'success',
      ipAddress: req.ip,
    });
    return reply.send({ success: true, message: '2FA disabled' });
  });

  fastify.get('/api/v1/auth/sessions', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const cookieToken = (req.cookies as Record<string, string> | undefined)?.pm2_refresh_token;
    const currentSessionId = cookieToken?.split(':')[0];
    const listRes = sessionService.listUserSessions(user.id, currentSessionId);
    if (!listRes.ok) {
      return reply.status(500).send({ code: listRes.error.code, message: listRes.error.message });
    }
    return reply.send(listRes.value);
  });

  fastify.delete('/api/v1/auth/sessions/:sessionId', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const { sessionId } = req.params as { sessionId: string };
    sessionService.revokeSession(sessionId, user.id);
    securityAuditService.logEvent({
      event: 'auth:session_revoked',
      userId: user.id,
      username: user.username,
      status: 'success',
      ipAddress: req.ip,
      details: { sessionId },
    });
    return reply.send({ success: true });
  });

  fastify.post('/api/v1/auth/sessions/revoke-all', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const cookieToken = (req.cookies as Record<string, string> | undefined)?.pm2_refresh_token;
    const currentSessionId = cookieToken?.split(':')[0];
    sessionService.revokeAllOtherSessions(user.id, currentSessionId);
    securityAuditService.logEvent({
      event: 'auth:session_revoked',
      userId: user.id,
      username: user.username,
      status: 'success',
      ipAddress: req.ip,
      details: { action: 'revoke_all_other' },
    });
    return reply.send({ success: true });
  });

  fastify.get('/api/v1/auth/tokens', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const listRes = apiTokenService.listTokens(user.id);
    return reply.send(listRes.ok ? listRes.value : []);
  });

  fastify.post('/api/v1/auth/tokens', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'auth:tokens_manage');
    if (!user) return;
    const parsed = CreateApiTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }
    const disallowed = parsed.data.permissions.filter(
      (p) => !isAuthorized(user, p as PermissionAction),
    );
    if (disallowed.length > 0) {
      return reply.status(403).send({
        code: 'FORBIDDEN',
        message: `Cannot grant permissions exceeding your role: ${disallowed.join(', ')}`,
      });
    }
    const createRes = await apiTokenService.createToken(
      user.id,
      parsed.data.name,
      parsed.data.permissions as readonly PermissionAction[],
      parsed.data.expiresInDays,
    );
    if (!createRes.ok) {
      return reply
        .status(500)
        .send({ code: createRes.error.code, message: createRes.error.message });
    }
    securityAuditService.logEvent({
      event: 'token:created',
      userId: user.id,
      username: user.username,
      status: 'success',
      ipAddress: req.ip,
      details: { tokenName: parsed.data.name, tokenId: createRes.value.tokenInfo.id },
    });
    return reply.status(201).send(createRes.value);
  });

  fastify.delete('/api/v1/auth/tokens/:tokenId', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;
    const { tokenId } = req.params as { tokenId: string };
    apiTokenService.revokeToken(tokenId, user.id);
    securityAuditService.logEvent({
      event: 'token:revoked',
      userId: user.id,
      username: user.username,
      status: 'success',
      ipAddress: req.ip,
      details: { tokenId },
    });
    return reply.send({ success: true });
  });

  fastify.get('/api/v1/security/health', async (req, reply) => {
    const user = await authenticate(req, reply);
    if (!user) return;

    const userWithHash = usersRepo.findById(user.id);
    const twoFactorActive = userWithHash.ok && userWithHash.value?.twoFactorEnabled;
    const sessions = sessionService.listUserSessions(user.id);
    const tokens = apiTokenService.listTokens(user.id);

    return reply.send({
      twoFactorEnabled: Boolean(twoFactorActive),
      passwordAlgorithm: 'scrypt (Node.js native crypto)',
      activeSessionsCount: sessions.ok ? sessions.value.length : 0,
      activeTokensCount: tokens.ok ? tokens.value.length : 0,
      nodeInterconnect: 'Ed25519 Cryptographic Signatures',
      databaseStorage: 'SQLite WAL (2FA secrets encrypted with AES-256-GCM)',
    });
  });

  // User & Role Management Endpoints
  fastify.get('/api/v1/users', async (req, reply) => {
    const user = await authorizeUser(req, reply, 'security:view');
    if (!user) return;
    const listRes = usersRepo.list();
    return reply.send(listRes.ok ? listRes.value : []);
  });

  fastify.post('/api/v1/users', async (req, reply) => {
    const actor = await authorizeUser(req, reply, 'security:manage');
    if (!actor) return;

    const parsed = CreateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const passwordHash = await authService.hashPassword(parsed.data.password);
    const createRes = usersRepo.create({
      id: crypto.randomUUID(),
      username: parsed.data.username,
      email: parsed.data.email,
      passwordHash,
      roleId: `role-${parsed.data.roleName}`,
      mustChangePassword: true,
    });

    if (!createRes.ok) {
      return reply.status(409).send({ code: createRes.error.code, message: createRes.error.message });
    }

    securityAuditService.logEvent({
      event: 'user:created',
      userId: actor.id,
      username: actor.username,
      status: 'success',
      ipAddress: req.ip,
      details: { createdUserId: createRes.value.id, roleName: parsed.data.roleName },
    });

    return reply.status(201).send(createRes.value);
  });

  fastify.patch('/api/v1/users/:userId/role', async (req, reply) => {
    const actor = await authorizeUser(req, reply, 'security:manage');
    if (!actor) return;

    const { userId } = req.params as { userId: string };
    const parsed = UpdateUserRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ code: 'VALIDATION_ERROR', errors: parsed.error.issues });
    }

    const targetRes = usersRepo.findById(userId);
    if (!targetRes.ok || !targetRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'User not found' });
    }

    if (targetRes.value.roleName === 'admin' && parsed.data.roleName !== 'admin') {
      const allUsers = usersRepo.list();
      const adminCount = allUsers.ok
        ? allUsers.value.filter((u) => u.roleName === 'admin').length
        : 0;
      if (adminCount <= 1) {
        return reply
          .status(400)
          .send({ code: 'VALIDATION_ERROR', message: 'Cannot demote the last admin user' });
      }
    }

    const updateRes = usersRepo.updateRole(userId, `role-${parsed.data.roleName}`);
    if (!updateRes.ok) {
      return reply.status(500).send({ code: updateRes.error.code, message: updateRes.error.message });
    }

    securityAuditService.logEvent({
      event: 'user:role_changed',
      userId: actor.id,
      username: actor.username,
      status: 'success',
      ipAddress: req.ip,
      details: {
        targetUserId: userId,
        previousRole: targetRes.value.roleName,
        newRole: parsed.data.roleName,
      },
    });

    return reply.send({ success: true, userId, roleName: parsed.data.roleName });
  });

  fastify.delete('/api/v1/users/:userId', async (req, reply) => {
    const actor = await authorizeUser(req, reply, 'security:manage');
    if (!actor) return;

    const { userId } = req.params as { userId: string };
    if (userId === actor.id) {
      return reply
        .status(400)
        .send({ code: 'VALIDATION_ERROR', message: 'Cannot delete your own account' });
    }

    const targetRes = usersRepo.findById(userId);
    if (!targetRes.ok || !targetRes.value) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'User not found' });
    }

    const delRes = usersRepo.deleteUser(userId);
    if (!delRes.ok) {
      return reply.status(500).send({ code: delRes.error.code, message: delRes.error.message });
    }

    securityAuditService.logEvent({
      event: 'user:deleted',
      userId: actor.id,
      username: actor.username,
      status: 'success',
      ipAddress: req.ip,
      details: { deletedUserId: userId, deletedUsername: targetRes.value.username },
    });

    return reply.send({ success: true });
  });
};
