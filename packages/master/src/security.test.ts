import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DatabaseSync as Database } from 'node:sqlite';
import { generateEd25519KeyPair } from '@pm2-webui/shared';
import {
  MASTER_INIT_SQL,
  createUsersRepo,
  createSessionsRepo,
  createAuditRepo,
  createRecoveryCodesRepo,
  createApiTokensRepo,
} from './db/index.js';
import {
  createLockoutService,
  createTwoFactorService,
  createSessionService,
  createApiTokenService,
  createSecurityAuditService,
  createAuthService,
} from './security/index.js';

describe('Security services', () => {
  let db: any;
  let usersRepo: any;
  let sessionsRepo: any;
  let auditRepo: any;
  let recoveryCodesRepo: any;
  let apiTokensRepo: any;
  let securityAuditService: any;
  let lockoutService: any;
  let twoFactorService: any;
  let sessionService: any;
  let apiTokenService: any;
  let authService: any;
  const jwtSecret = 'test-jwt-secret-key-32-chars-long-abc';
  const masterKeyPair = generateEd25519KeyPair();

  beforeEach(async () => {
    db = new Database(':memory:');
    db.exec(MASTER_INIT_SQL);

    usersRepo = createUsersRepo({ db });
    sessionsRepo = createSessionsRepo({ db });
    auditRepo = createAuditRepo({ db });
    recoveryCodesRepo = createRecoveryCodesRepo({ db });
    apiTokensRepo = createApiTokensRepo({ db });

    securityAuditService = createSecurityAuditService({ auditRepo });
    lockoutService = createLockoutService({ usersRepo, maxAttempts: 3, lockoutDurationMs: 60000 });
    twoFactorService = createTwoFactorService({
      usersRepo,
      recoveryCodesRepo,
      encryptionKey: jwtSecret,
    });
    sessionService = createSessionService({ sessionsRepo, jwtSecret });
    apiTokenService = createApiTokenService({ apiTokensRepo, usersRepo, tokenSecret: jwtSecret });
    authService = createAuthService({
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
      email: 'admin@pm2.local',
      password: 'password123',
    });
  });

  describe('LockoutService & Brute-Force Defense', () => {
    it('locks out after max failed attempts and enforces cooldown', async () => {
      const ip = '192.168.1.100';
      const username = 'admin';

      expect(lockoutService.checkLockout(ip, username).isLocked).toBe(false);

      await lockoutService.recordFailure(ip, username);
      await lockoutService.recordFailure(ip, username);
      expect(lockoutService.checkLockout(ip, username).isLocked).toBe(false);

      await lockoutService.recordFailure(ip, username); // 3rd failure (maxAttempts = 3)
      const status = lockoutService.checkLockout(ip, username);
      expect(status.isLocked).toBe(true);
      expect(status.remainingSeconds).toBeGreaterThan(0);

      // Login attempt should now be rejected by AuthService
      const loginRes = await authService.login(username, 'wrong-password', ip);
      expect(loginRes.ok).toBe(false);
      expect(loginRes.error.code).toBe('FORBIDDEN');
    });

    it('resets failed attempts upon successful login', async () => {
      const ip = '192.168.1.101';
      const username = 'admin';

      await lockoutService.recordFailure(ip, username);
      await lockoutService.recordSuccess(ip, username);

      expect(lockoutService.checkLockout(ip, username).isLocked).toBe(false);
    });
  });

  describe('TwoFactorService & At-Rest Encryption', () => {
    it('sets up, encrypts secret at rest, verifies TOTP and single-use recovery codes', async () => {
      const userRes = usersRepo.findByUsername('admin');
      const userId = userRes.value.id;

      // 1. Generate setup
      const setupRes = twoFactorService.generateSetup(userId, 'admin');
      expect(setupRes.ok).toBe(true);
      const { secret, recoveryCodes } = setupRes.value;

      // 2. Enable 2FA with generated secret & valid code (formatted with space)
      const { generateTotpCode } = await import('@pm2-webui/shared');
      const validCode = generateTotpCode(secret);
      const formattedCode = `${validCode.slice(0, 3)} ${validCode.slice(3)}`;

      const enableRes = await twoFactorService.enable(userId, secret, formattedCode, recoveryCodes);
      expect(enableRes.ok).toBe(true);

      // Check DB: secret must NOT be plaintext
      const dbUser = usersRepo.findById(userId).value;
      expect(dbUser.twoFactorEnabled).toBe(true);
      expect(dbUser.twoFactorSecretEnc).toBeDefined();
      expect(dbUser.twoFactorSecretEnc).not.toBe(secret); // Encrypted via AES-256-GCM

      // 3. Verify TOTP code (both raw and formatted)
      const verifyTotpRes = await twoFactorService.verifyCodeOrRecovery(userId, formattedCode);
      expect(verifyTotpRes.ok).toBe(true);
      expect(verifyTotpRes.value).toBe(true);

      // 4. Verify Single-Use Recovery Code
      const recoveryCode1 = recoveryCodes[0];
      const verifyRec1 = await twoFactorService.verifyCodeOrRecovery(userId, recoveryCode1);
      expect(verifyRec1.ok).toBe(true);
      expect(verifyRec1.value).toBe(true);

      // 5. Consuming the SAME recovery code twice must FAIL
      const verifyRec1Again = await twoFactorService.verifyCodeOrRecovery(userId, recoveryCode1);
      expect(verifyRec1Again.ok).toBe(true);
      expect(verifyRec1Again.value).toBe(false);

      // 6. Test AuthService End-to-End 2FA Login Challenge & Verification
      const loginRes = await authService.login('admin', 'password123', '127.0.0.1');
      expect(loginRes.ok).toBe(true);
      expect(loginRes.value.requires2FA).toBe(true);
      if (loginRes.value.requires2FA) {
        const tempToken = loginRes.value.tempToken;
        expect(tempToken).toBeDefined();

        // 6a. Attempt with invalid code fails
        const badVerify = await authService.verify2FALogin(tempToken, '000000', '127.0.0.1');
        expect(badVerify.ok).toBe(false);
        expect(badVerify.error.code).toBe('UNAUTHORIZED');

        // 6b. Attempt with valid TOTP code succeeds and returns access tokens
        const currentCode = generateTotpCode(secret);
        const goodVerify = await authService.verify2FALogin(
          tempToken,
          `${currentCode.slice(0, 3)} ${currentCode.slice(3)}`,
          '127.0.0.1',
        );
        expect(goodVerify.ok).toBe(true);
        expect(goodVerify.value.accessToken).toBeDefined();
        expect(goodVerify.value.user.username).toBe('admin');
      }

      // 7. Disable 2FA
      const disableRes = await twoFactorService.disable(userId);
      expect(disableRes.ok).toBe(true);
      const disabledUser = usersRepo.findById(userId).value;
      expect(disabledUser.twoFactorEnabled).toBe(false);
    });
  });

  describe('SessionService & Family Token Rotation with Replay Detection', () => {
    it('rotates refresh token and revokes entire family on replay attack', () => {
      const userRes = usersRepo.findByUsername('admin');
      const userId = userRes.value.id;
      const ip = '127.0.0.1';

      // 1. Create Session
      const sessionRes = sessionService.createSession(userId, ip);
      expect(sessionRes.ok).toBe(true);
      const initialToken = sessionRes.value.fullRefreshToken;

      // 2. Rotate Token
      const rotate1 = sessionService.rotateRefreshToken(initialToken, ip);
      expect(rotate1.ok).toBe(true);
      const secondToken = rotate1.value.fullRefreshToken;
      expect(secondToken).not.toBe(initialToken);

      // 3. REPLAY ATTACK: Attacker presents the old initialToken
      const replayAttempt = sessionService.rotateRefreshToken(initialToken, ip);
      expect(replayAttempt.ok).toBe(false);
      expect(replayAttempt.error.message.toLowerCase()).toContain('reused');

      // 4. Legitimate user's secondToken must also now be revoked because family was compromised!
      const legitAttempt = sessionService.rotateRefreshToken(secondToken, ip);
      expect(legitAttempt.ok).toBe(false);
      expect(legitAttempt.error.message.toLowerCase()).toContain('reused');
    });
  });

  describe('ApiTokenService (Scoped Personal Access Tokens)', () => {
    it('creates, lists, validates scoped permissions and revokes PATs', async () => {
      const userRes = usersRepo.findByUsername('admin');
      const userId = userRes.value.id;

      // 1. Create scoped PAT
      const createRes = await apiTokenService.createToken(
        userId,
        'CI/CD Deploy Token',
        ['deploy:trigger', 'deploy:view'],
        30,
      );
      expect(createRes.ok).toBe(true);
      const { tokenInfo, rawToken } = createRes.value;
      expect(rawToken.startsWith('pm2_pat_')).toBe(true);

      // 2. Verify with allowed permission
      const verifyAllowed = await apiTokenService.verifyPat(rawToken, 'deploy:trigger');
      expect(verifyAllowed.ok).toBe(true);
      expect(verifyAllowed.value.user.id).toBe(userId);

      // 3. Verify with forbidden permission
      const verifyForbidden = await apiTokenService.verifyPat(rawToken, 'process:manage');
      expect(verifyForbidden.ok).toBe(false);
      expect(verifyForbidden.error.code).toBe('FORBIDDEN');

      // 4. Revoke token
      const revokeRes = apiTokenService.revokeToken(tokenInfo.id, userId);
      expect(revokeRes.ok).toBe(true);

      // 5. Verify revoked token fails
      const verifyRevoked = await apiTokenService.verifyPat(rawToken);
      expect(verifyRevoked.ok).toBe(false);
      expect(verifyRevoked.error.code).toBe('UNAUTHORIZED');
    });
  });

  describe('Password Management & Forced First-Use Change', () => {
    it('forces password change when default password is used', async () => {
      const freshDb = new Database(':memory:');
      freshDb.exec(MASTER_INIT_SQL);
      const freshUsersRepo = createUsersRepo({ db: freshDb });
      const freshSessionsRepo = createSessionsRepo({ db: freshDb });
      const freshSessionService = createSessionService({
        sessionsRepo: freshSessionsRepo,
        jwtSecret,
      });
      const freshAuthService = createAuthService({
        usersRepo: freshUsersRepo,
        lockoutService,
        twoFactorService,
        sessionService: freshSessionService,
        securityAuditService,
        masterKeyPair,
        jwtSecret,
      });

      // Default password should set mustChangePassword = true
      const defaultAdminRes = await freshAuthService.ensureInitialAdmin();
      expect(defaultAdminRes.ok).toBe(true);
      if (defaultAdminRes.ok) {
        expect(defaultAdminRes.value?.mustChangePassword).toBe(true);
      }

      const loginRes = await freshAuthService.login('admin', 'adminpassword123', '127.0.0.1');
      expect(loginRes.ok).toBe(true);
      if (loginRes.ok && !loginRes.value.requires2FA) {
        expect(loginRes.value.user.mustChangePassword).toBe(true);
      }
    });

    it('changes password successfully, rejects incorrect current, and clears mustChangePassword', async () => {
      const userRes = usersRepo.findByUsername('admin');
      if (!userRes.ok || !userRes.value) throw new Error('Admin not found');
      const userId = userRes.value.id;

      // 1. Reject wrong current password
      const wrongCurr = await authService.changePassword(
        userId,
        'wrongpassword',
        'newsecret123',
        '127.0.0.1',
      );
      expect(wrongCurr.ok).toBe(false);
      if (!wrongCurr.ok) {
        expect(wrongCurr.error.code).toBe('UNAUTHORIZED');
      }

      // 2. Reject same password
      const samePass = await authService.changePassword(
        userId,
        'password123',
        'password123',
        '127.0.0.1',
      );
      expect(samePass.ok).toBe(false);
      if (!samePass.ok) {
        expect(samePass.error.code).toBe('VALIDATION_ERROR');
      }

      // 3. Successfully change password
      const successChange = await authService.changePassword(
        userId,
        'password123',
        'newStr0ngPass!',
        '127.0.0.1',
      );
      expect(successChange.ok).toBe(true);
      if (successChange.ok) {
        expect(successChange.value.mustChangePassword).toBe(false);
      }

      // 4. Old password no longer works
      const oldLogin = await authService.login('admin', 'password123', '127.0.0.1');
      expect(oldLogin.ok).toBe(false);

      // 5. New password works
      const newLogin = await authService.login('admin', 'newStr0ngPass!', '127.0.0.1');
      expect(newLogin.ok).toBe(true);
      if (newLogin.ok && !newLogin.value.requires2FA) {
        expect(newLogin.value.user.mustChangePassword).toBe(false);
      }
    });

    it('enforces lockout on 2FA verification brute-force and rejects un-setup 2FA enable', async () => {
      const { generateTotpCode, generateTotpSecret } = await import('@pm2-webui/shared');
      const userId = usersRepo.findByUsername('admin').value.id;

      // Un-setup secret must be rejected
      const bogusSecret = generateTotpSecret();
      const bogusEnable = await twoFactorService.enable(userId, bogusSecret, generateTotpCode(bogusSecret), ['AAAA-BBBB-CCCC']);
      expect(bogusEnable.ok).toBe(false);

      // Legit setup
      const setup = twoFactorService.generateSetup(userId, 'admin').value;
      await twoFactorService.enable(userId, setup.secret, generateTotpCode(setup.secret), setup.recoveryCodes);

      const login = await authService.login('admin', 'password123', '10.0.0.50');
      expect(login.ok && login.value.requires2FA).toBe(true);
      if (login.ok && login.value.requires2FA) {
        for (let i = 0; i < 3; i++) {
          await authService.verify2FALogin(login.value.tempToken, '000000', '10.0.0.50');
        }
        const lockedRes = await authService.verify2FALogin(login.value.tempToken, generateTotpCode(setup.secret), '10.0.0.50');
        expect(lockedRes.ok).toBe(false);
        if (!lockedRes.ok) expect(lockedRes.error.code).toBe('FORBIDDEN');
      }
    });

    it('blocks bracketed IPv6 and IPv4-mapped loopback SSRF webhooks', async () => {
      const { createNotificationEngine } = await import('./notifications/index.js');
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
      try {
        const mockSettingsRepo = {
          getGlobalSettings: () => ({
            ok: true as const,
            value: {
              logRetentionDays: 7,
              metricsRetentionDays: 30,
              logCompressionThresholdMb: 10,
              alertWebhooks: [
                { url: 'http://[::1]:3005/hook', type: 'generic' as const, events: ['crash' as const] },
                { url: 'http://[::ffff:127.0.0.1]:3005/hook', type: 'generic' as const, events: ['crash' as const] },
                { url: 'http://[::ffff:7f00:1]/hook', type: 'generic' as const, events: ['crash' as const] },
              ],
            },
          }),
          updateGlobalSettings: () => ({ ok: true as const, value: {} as any }),
        };
        const engine = createNotificationEngine({ settingsRepo: mockSettingsRepo as any });
        await engine.dispatchAlert({
          event: 'crash',
          title: 'Crash',
          message: 'Test',
          timestamp: Date.now(),
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('does not mutate existing pending node metadata or auto-approve before signature verification', async () => {
      const { createNodesRepo } = await import('./db/repos/nodesRepo.js');
      const { createNodeRegistry } = await import('./registry/index.js');
      const { generateEd25519KeyPair } = await import('@pm2-webui/shared');

      const nodesRepo = createNodesRepo({ db });
      const origKeys = generateEd25519KeyPair();
      const attackerKeys = generateEd25519KeyPair();
      const masterKeys = generateEd25519KeyPair();

      nodesRepo.create({
        id: 'pending-node-1',
        hostname: 'original-host',
        ipAddress: '10.0.0.10',
        port: 4321,
        publicKey: origKeys.publicKey,
        connectivityMode: 'relay',
        status: 'pending',
        version: '1.0.0',
        enrolledAt: Date.now(),
        lastSeenAt: Date.now(),
      });

      const registry = createNodeRegistry({
        nodesRepo,
        auditRepo,
        masterKeyPair: masterKeys,
        joinToken: 'cluster-secret',
      });

      // Attacker presents valid joinToken + spoofed hostname & key without valid signature
      registry.initiateHandshake({
        agentId: 'pending-node-1',
        publicKey: attackerKeys.publicKey,
        hostname: 'hijacked-host',
        ipAddress: '10.0.0.99',
        port: 9999,
        version: '9.9.9',
        joinToken: 'cluster-secret',
      });

      const after = nodesRepo.findById('pending-node-1');
      expect(after.ok && after.value?.status).toBe('pending');
      expect(after.ok && after.value?.hostname).toBe('original-host');
      expect(after.ok && after.value?.publicKey).toBe(origKeys.publicKey);
    });

    it('resets failure count after lockout duration expires', async () => {
      const shortLockout = createLockoutService({
        usersRepo,
        maxAttempts: 2,
        lockoutDurationMs: 25,
      });
      await shortLockout.recordFailure('203.0.113.10');
      await shortLockout.recordFailure('203.0.113.10');
      // Wait for IP tracker threshold (2 * 3 = 6)
      for (let i = 0; i < 4; i++) {
        await shortLockout.recordFailure('203.0.113.10');
      }
      expect(shortLockout.checkLockout('203.0.113.10').isLocked).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      expect(shortLockout.checkLockout('203.0.113.10').isLocked).toBe(false);
      // Single failure after expiry must not immediately re-lock
      await shortLockout.recordFailure('203.0.113.10');
      expect(shortLockout.checkLockout('203.0.113.10').isLocked).toBe(false);
    });
  });
});
