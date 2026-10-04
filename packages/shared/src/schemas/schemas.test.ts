import { describe, it, expect } from 'vitest';
import {
  ProcessActionRequestSchema,
  ProcessScaleRequestSchema,
  LoginRequestSchema,
  GitBranchSchema,
  GitRepoUrlSchema,
  CreateGitAppSchema,
  DeployTriggerSchema,
  CreateApiTokenSchema,
} from './index.js';

describe('Shared Schemas Validation', () => {
  it('validates process action requests', () => {
    const req = {
      action: 'restart',
      target: 'api-service',
    };
    expect(ProcessActionRequestSchema.safeParse(req).success).toBe(true);

    const invalidReq = {
      action: 'destroy',
      target: 'api-service',
    };
    expect(ProcessActionRequestSchema.safeParse(invalidReq).success).toBe(false);
  });

  it('validates process scale requests', () => {
    expect(
      ProcessScaleRequestSchema.safeParse({ target: 'api-service', instances: 4 }).success,
    ).toBe(true);
    expect(
      ProcessScaleRequestSchema.safeParse({ target: 'api-service', instances: 0 }).success,
    ).toBe(false);
  });

  it('validates login request schema', () => {
    expect(
      LoginRequestSchema.safeParse({ username: 'admin', password: 'password123' }).success,
    ).toBe(true);
    expect(LoginRequestSchema.safeParse({ username: '', password: '123' }).success).toBe(false);
  });

  it('blocks shell injection attempts in Git branch names and repo URLs', () => {
    // Valid branch names
    expect(GitBranchSchema.safeParse('main').success).toBe(true);
    expect(GitBranchSchema.safeParse('feature/auth-2fa').success).toBe(true);
    expect(GitBranchSchema.safeParse('release-1.0.0_beta').success).toBe(true);

    // Shell injection payloads in branch names
    expect(GitBranchSchema.safeParse('main; rm -rf /').success).toBe(false);
    expect(GitBranchSchema.safeParse('feature && whoami').success).toBe(false);
    expect(GitBranchSchema.safeParse('branch`id`').success).toBe(false);
    expect(GitBranchSchema.safeParse('branch$(whoami)').success).toBe(false);
    expect(GitBranchSchema.safeParse('branch|cat /etc/passwd').success).toBe(false);

    // Valid and invalid repository URLs
    expect(GitRepoUrlSchema.safeParse('https://github.com/org/repo.git').success).toBe(true);
    expect(GitRepoUrlSchema.safeParse('git@github.com:org/repo.git').success).toBe(true);
    expect(GitRepoUrlSchema.safeParse('https://github.com/org/repo.git; rm -rf /').success).toBe(false);
    expect(GitRepoUrlSchema.safeParse('https://github.com/org/repo.git`id`').success).toBe(false);

    // CreateGitAppSchema validation
    expect(
      CreateGitAppSchema.safeParse({
        name: 'web-service',
        nodeId: 'master',
        repoUrl: 'https://github.com/org/repo.git',
        branch: 'main; touch /tmp/pwned',
      }).success,
    ).toBe(false);

    // DeployTriggerSchema validation
    expect(
      DeployTriggerSchema.safeParse({
        branch: 'main && evil-command',
      }).success,
    ).toBe(false);

    // Git flag / ref traversal injection
    expect(GitBranchSchema.safeParse('-f').success).toBe(false);
    expect(GitBranchSchema.safeParse('--upload-pack=id').success).toBe(false);
    expect(GitBranchSchema.safeParse('feature..main').success).toBe(false);
    expect(GitBranchSchema.safeParse('refs/main.lock').success).toBe(false);
    expect(GitBranchSchema.safeParse('main.').success).toBe(false);

    // CreateApiTokenSchema restricts permissions to known actions
    expect(
      CreateApiTokenSchema.safeParse({ name: 'bad', permissions: ['fake:admin'] }).success,
    ).toBe(false);
    expect(
      CreateApiTokenSchema.safeParse({ name: 'good', permissions: ['process:view'] }).success,
    ).toBe(true);
  });
});
