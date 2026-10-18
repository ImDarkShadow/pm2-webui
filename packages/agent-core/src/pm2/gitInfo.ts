import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ProcessGitInfo } from '@pm2-webui/shared';

const execFileAsync = promisify(execFile);

interface GitCacheEntry {
  readonly timestamp: number;
  readonly info?: ProcessGitInfo;
}

const gitCache = new Map<string, GitCacheEntry>();
const inFlight = new Set<string>();
const CACHE_TTL_MS = 60000; // 60s cache TTL
const MAX_CACHE_ENTRIES = 200;

const runGitQuick = async (cwd: string, args: string[]): Promise<string> => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 1000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
};

export const refreshProcessGitInfo = async (cwd?: string): Promise<ProcessGitInfo | undefined> => {
  if (!cwd || typeof cwd !== 'string') return undefined;
  if (inFlight.has(cwd)) return gitCache.get(cwd)?.info;

  inFlight.add(cwd);
  const now = Date.now();
  try {
    if (!fs.existsSync(cwd)) {
      gitCache.set(cwd, { timestamp: now, info: undefined });
      return undefined;
    }

    // Check if directory or parent has a git repo
    let currentDir = cwd;
    let hasGit = false;
    for (let i = 0; i < 4; i++) {
      if (fs.existsSync(path.join(currentDir, '.git'))) {
        hasGit = true;
        break;
      }
      const parent = path.dirname(currentDir);
      if (parent === currentDir) break;
      currentDir = parent;
    }

    if (!hasGit) {
      gitCache.set(cwd, { timestamp: now, info: undefined });
      return undefined;
    }

    const [logRaw, branchRaw, remoteUrlRaw, dirtyStatus] = await Promise.all([
      runGitQuick(cwd, ['log', '-1', '--format=%H%n%h%n%an%n%B%n%ct']).catch(() => ''),
      runGitQuick(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'main'),
      runGitQuick(cwd, ['config', '--get', 'remote.origin.url']).catch(() => ''),
      runGitQuick(cwd, ['status', '--porcelain']).catch(() => ''),
    ]);

    const logLines = logRaw.split('\n');
    const commitHash = logLines[0] || undefined;
    const shortCommit = logLines[1] || (commitHash ? commitHash.slice(0, 7) : undefined);
    const commitAuthor = logLines[2] || undefined;
    const commitMessage = logLines.slice(3, -1).join('\n').trim() || undefined;
    const commitDateSec = parseInt(logLines[logLines.length - 1] || '0', 10);
    const commitDate = commitDateSec ? commitDateSec * 1000 : undefined;

    const gitInfo: ProcessGitInfo = {
      branch: branchRaw || 'main',
      commitHash,
      shortCommit,
      commitMessage,
      commitAuthor,
      commitDate,
      remoteUrl: remoteUrlRaw || undefined,
      isDirty: dirtyStatus.length > 0,
    };

    if (gitCache.size >= MAX_CACHE_ENTRIES) {
      gitCache.clear();
    }
    gitCache.set(cwd, { timestamp: now, info: gitInfo });
    return gitInfo;
  } catch {
    gitCache.set(cwd, { timestamp: now, info: undefined });
    return undefined;
  } finally {
    inFlight.delete(cwd);
  }
};

export const extractProcessGitInfo = (cwd?: string): ProcessGitInfo | undefined => {
  if (!cwd || typeof cwd !== 'string') return undefined;

  const cached = gitCache.get(cwd);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.info;
  }

  void refreshProcessGitInfo(cwd);
  return cached?.info;
};
