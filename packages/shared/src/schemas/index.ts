import { z } from 'zod';
import { ALLOWED_PM2_PLUGINS, PermissionAction } from '../types/index.js';
import { SYSTEM_ROLE_PERMISSIONS } from '../rbac/index.js';

const ALL_PERMISSION_ACTIONS = SYSTEM_ROLE_PERMISSIONS.admin as unknown as readonly [
  PermissionAction,
  ...PermissionAction[],
];

export const HandshakeInitSchema = z.object({
  agentId: z.string().min(1).max(128),
  publicKey: z.string().min(1).max(4096),
  hostname: z.string().min(1).max(255),
  version: z.string().min(1).max(64),
  ipAddress: z.string().max(128).optional(),
  port: z.number().int().min(1).max(65535),
  joinToken: z.string().max(512).optional(),
  cpuCores: z.number().int().positive().max(4096).optional(),
});

// Common Schemas
export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(500).default(50),
});

// Node Schemas
export const ConnectivityModeSchema = z.enum(['direct', 'relay', 'unknown']);
export const NodeStatusSchema = z.enum(['online', 'offline', 'pending', 'rejected', 'revoked']);


// Process Action & Scaling Schemas
export const ProcessActionSchema = z.enum(['start', 'stop', 'restart', 'reload', 'delete']);

export const ProcessActionRequestSchema = z.object({
  action: ProcessActionSchema,
  target: z.union([z.string().min(1), z.number().int()]),
  options: z
    .object({
      env: z.record(z.string(), z.string()).optional(),
      instances: z.number().int().min(1).max(32).optional(),
    })
    .optional(),
});

export const BatchProcessActionSchema = z.object({
  action: ProcessActionSchema,
  targets: z.array(z.union([z.string().min(1), z.number().int()])).min(1),
});

export const ProcessScaleRequestSchema = z.object({
  target: z.union([z.string().min(1), z.number().int()]),
  instances: z
    .number()
    .int()
    .min(1, 'Instances must be at least 1')
    .max(128, 'Instances capped at 128 for safety'),
});

export const ProcessActionTriggerRequestSchema = z.object({
  target: z.union([z.string().min(1), z.number().int()]),
  actionName: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9_:-]+$/, 'Invalid action name format'),
  params: z.record(z.string(), z.unknown()).optional(),
});

// PM2 Plugin Schemas (Strictly Allowed Fixed Whitelist)
export const PluginInstallRequestSchema = z.object({
  pluginName: z.enum(ALLOWED_PM2_PLUGINS, {
    error: `Plugin must be one of the pre-approved plugins: ${ALLOWED_PM2_PLUGINS.join(', ')}`,
  }),
});

export const PluginUninstallRequestSchema = PluginInstallRequestSchema;

// Metrics Schemas

export const BoundedMetricsQuerySchema = z.object({
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().positive().max(2000).default(500),
  bucketMs: z.coerce.number().int().positive().optional(),
});

export const ErrorTraceQuerySchema = z.object({
  processName: z.string().optional(),
  status: z.enum(['unresolved', 'resolved', 'ignored', 'all']).default('unresolved'),
  limit: z.coerce.number().int().positive().max(500).default(50),
});

// Log Schemas
export const LogGranularitySchema = z.enum(['1s', '10s', '1m', '10m', '1h']);
export const LogStreamTypeSchema = z.enum(['stdout', 'stderr', 'both']);

export const LogQuerySchema = z.object({
  processName: z.string().min(1),
  stream: LogStreamTypeSchema.default('both'),
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  search: z.string().optional(),
  isRegex: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().positive().max(5000).default(500),
  offset: z.coerce.number().int().nonnegative().default(0),
});

export const LogTreeQuerySchema = z.object({
  processName: z.string().min(1),
  granularity: LogGranularitySchema.default('1m'),
  from: z.coerce.number().int(),
  to: z.coerce.number().int(),
});

// Auth & User Schemas
export const RoleNameSchema = z.enum(['admin', 'operator', 'viewer']);

export const CreateUserSchema = z.object({
  username: z
    .string()
    .min(2)
    .max(50)
    .regex(/^[a-zA-Z0-9_.-]+$/, 'Invalid username format'),
  email: z.string().email(),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters long')
    .refine((val) => /[A-Za-z]/.test(val) && /[0-9]/.test(val), {
      message: 'Password must contain both letters and numbers',
    }),
  roleName: RoleNameSchema.default('viewer'),
});

export const UpdateUserRoleSchema = z.object({
  roleName: RoleNameSchema,
});

export const LoginRequestSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(6),
});

export const RefreshTokenRequestSchema = z.object({
  refreshToken: z.string().min(1).optional(),
});


export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z
    .string()
    .min(8, 'New password must be at least 8 characters long')
    .refine((val) => /[A-Za-z]/.test(val) && /[0-9]/.test(val), {
      message: 'New password must contain both letters and numbers',
    }),
});

// Settings Schema
export const GlobalSettingsSchema = z.object({
  logRetentionDays: z.number().int().positive().default(7),
  metricsRetentionDays: z.number().int().positive().default(30),
  logCompressionThresholdMb: z.number().int().positive().default(10),
  alertWebhooks: z
    .array(
      z.object({
        url: z
          .string()
          .url()
          .refine((u) => /^https?:\/\//i.test(u), 'Webhook URL must use http or https'),
        type: z.enum(['slack', 'discord', 'generic']),
        events: z.array(z.enum(['crash', 'high_cpu', 'offline'])),
      }),
    )
    .optional(),
});

// Git Deployment Schemas
export const GitBranchSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9/_.-]+$/, 'Invalid branch name format')
  .refine(
    (b) =>
      !b.startsWith('-') &&
      !b.startsWith('/') &&
      !b.endsWith('/') &&
      !b.endsWith('.') &&
      !b.endsWith('.lock') &&
      !b.includes('..') &&
      !b.includes('//'),
    'Invalid git branch reference',
  );

export const GitRepoUrlSchema = z
  .string()
  .min(1)
  .max(500)
  .regex(/^(https?:\/\/|git@|ssh:\/\/)[^\s;`$|&><]+$/, 'Invalid repository URL');

export const GitCommitHashSchema = z
  .string()
  .min(4)
  .max(64)
  .regex(/^[a-fA-F0-9]+$/, 'Invalid commit hash format');

export const CreateGitAppSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9_\-.]+$/, 'Invalid process name format'),
  nodeId: z.string().min(1),
  repoUrl: GitRepoUrlSchema,
  branch: GitBranchSchema.default('main'),
  installCommand: z.string().max(500).optional(),
  buildCommand: z.string().max(500).optional(),
  startScript: z.string().min(1).max(500).default('index.js'),
  execMode: z.enum(['fork_mode', 'cluster_mode']).default('fork_mode'),
  instances: z.number().int().min(1).max(32).default(1),
  env: z.record(z.string(), z.string()).optional(),
  autoDeploy: z.boolean().default(false),
});

export const UpdateGitAppSchema = CreateGitAppSchema.partial();

export const DeployTriggerSchema = z.object({
  branch: GitBranchSchema.optional(),
  commitHash: GitCommitHashSchema.optional(),
});


// Security, 2FA & PAT Schemas
export const Verify2FASchema = z.object({
  tempToken: z.string().min(1, 'Temporary token is required'),
  code: z.string().min(6, 'Verification code must be at least 6 characters').max(24),
});

export const Enable2FASchema = z.object({
  secret: z.string().min(16, 'Invalid 2FA secret'),
  code: z.string().min(6, 'TOTP code must be at least 6 characters').max(10),
  recoveryCodes: z.array(z.string()).min(1, 'Recovery codes are required'),
});

export const Disable2FASchema = z.object({
  password: z.string().min(1, 'Current password is required to disable 2FA'),
});

export const CreateApiTokenSchema = z.object({
  name: z.string().min(1, 'Token name is required').max(50),
  permissions: z
    .array(z.enum(ALL_PERMISSION_ACTIONS))
    .min(1, 'At least one permission is required'),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

// Cluster-Wide Multi-Node Schemas
export const ClusterDeploySchema = z.object({
  targetNodeIds: z.array(z.string()).optional(),
  branch: GitBranchSchema.optional(),
  commitHash: GitCommitHashSchema.optional(),
  strategy: z.enum(['parallel', 'rolling']).default('parallel'),
});

export const ClusterRollbackSchema = z.object({
  deployId: z.string().uuid(),
  targetNodeIds: z.array(z.string()).optional(),
});

export const CrossNodeBatchActionSchema = z.object({
  action: ProcessActionSchema,
  targets: z
    .array(
      z.object({
        nodeId: z.string().min(1),
        pmId: z.union([z.string().min(1), z.number().int()]),
      }),
    )
    .min(1),
});

export const UserPreferencesSchema = z.object({
  processViewMode: z.enum(['cards', 'table']).optional(),
  density: z.enum(['comfortable', 'compact']).optional(),
  visibleWidgets: z.array(z.string()).optional(),
  sidebarCollapsed: z.boolean().optional(),
  selectedNodeFilter: z.string().optional(),
  theme: z.enum(['dark', 'light', 'system']).optional(),
});
