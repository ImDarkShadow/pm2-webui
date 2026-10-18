import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Result, ok, err, createAppError } from '@pm2-webui/shared';

export interface CommitInfo {
  readonly hash: string;
  readonly shortHash: string;
  readonly author: string;
  readonly message: string;
  readonly date: number;
}

const isSafeGitRef = (ref: string): boolean => {
  return (
    Boolean(ref) &&
    /^[a-zA-Z0-9/_.-]+$/.test(ref) &&
    !ref.startsWith('-') &&
    !ref.startsWith('/') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.') &&
    !ref.endsWith('.lock') &&
    !ref.includes('..') &&
    !ref.includes('//')
  );
};

const runSpawnCommand = (
  command: string,
  args: readonly string[] | null,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  label: string,
  onLog?: (chunk: string) => void,
): Promise<Result<{ stdout: string; stderr: string; exitCode: number }>> => {
  return new Promise((resolve) => {
    let stdoutAcc = '';
    let stderrAcc = '';
    let isTimedOut = false;
    let settled = false;

    const finish = (result: Result<{ stdout: string; stderr: string; exitCode: number }>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child =
      args === null
        ? spawn(command, { cwd, shell: true, env })
        : spawn(command, args, { cwd, shell: false, env });

    const timer = setTimeout(() => {
      isTimedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout?.on('data', (data) => {
      const str = data.toString();
      stdoutAcc += str;
      onLog?.(str);
    });

    child.stderr?.on('data', (data) => {
      const str = data.toString();
      stderrAcc += str;
      onLog?.(str);
    });

    child.on('close', (code) => {
      if (isTimedOut) {
        return finish(
          err(createAppError('TIMEOUT', `${label} timed out after ${timeoutMs / 1000}s`)),
        );
      }

      if (code !== 0) {
        return finish(
          err(
            createAppError('INTERNAL_ERROR', `${label} failed with exit code ${code}`, undefined, {
              stdout: stdoutAcc,
              stderr: stderrAcc,
            }),
          ),
        );
      }

      finish(ok({ stdout: stdoutAcc, stderr: stderrAcc, exitCode: code ?? 0 }));
    });

    child.on('error', (error) => {
      finish(
        err(createAppError('INTERNAL_ERROR', `Failed to spawn ${label}: ${error.message}`, undefined, error)),
      );
    });
  });
};

/**
 * Execute git commands using strict argument arrays without shell interpolation (shell: false).
 */
export const runGitCommand = (
  args: readonly string[],
  cwd: string,
  env: Record<string, string> = {},
  timeoutMs = 120000,
  onLog?: (chunk: string) => void,
): Promise<Result<{ stdout: string; stderr: string; exitCode: number }>> => {
  return runSpawnCommand(
    'git',
    args,
    cwd,
    { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0', CI: 'true' } as Record<string, string>,
    timeoutMs,
    `git ${args.join(' ')}`,
    onLog,
  );
};

/**
 * Execute arbitrary build or install scripts (e.g. npm install, build commands).
 */
export const runShellCommand = (
  command: string,
  cwd: string,
  env: Record<string, string> = {},
  timeoutMs = 300000, // 5 min default
  onLog?: (chunk: string) => void,
): Promise<Result<{ stdout: string; stderr: string; exitCode: number }>> => {
  return runSpawnCommand(
    command,
    null,
    cwd,
    { ...process.env, ...env, CI: 'true', DEBIAN_FRONTEND: 'noninteractive' } as Record<
      string,
      string
    >,
    timeoutMs,
    command,
    onLog,
  );
};

export const syncGitRepo = async (
  repoUrl: string,
  repoDir: string,
  branch: string,
  onLog?: (chunk: string) => void,
): Promise<Result<void>> => {
  try {
    if (!isSafeGitRef(branch)) {
      return err(createAppError('VALIDATION_ERROR', `Invalid git branch name: "${branch}"`));
    }
    if (!fs.existsSync(repoDir)) {
      fs.mkdirSync(repoDir, { recursive: true });
      onLog?.(`[Git] Cloning ${repoUrl} (branch: ${branch})...\n`);
      const cloneRes = await runGitCommand(
        ['clone', '--branch', branch, '--single-branch', '--', repoUrl, '.'],
        repoDir,
        {},
        120000,
        onLog,
      );
      if (!cloneRes.ok) return cloneRes;
    } else {
      onLog?.(`[Git] Fetching latest changes from origin (branch: ${branch})...\n`);
      const fetchRes = await runGitCommand(['fetch', 'origin', branch], repoDir, {}, 60000, onLog);
      if (!fetchRes.ok) return fetchRes;

      const checkoutRes = await runGitCommand(['checkout', '--', branch], repoDir, {}, 30000, onLog);
      if (!checkoutRes.ok) return checkoutRes;

      const resetRes = await runGitCommand(
        ['reset', '--hard', `origin/${branch}`],
        repoDir,
        {},
        30000,
        onLog,
      );
      if (!resetRes.ok) return resetRes;
    }

    return ok(undefined);
  } catch (error) {
    return err(createAppError('INTERNAL_ERROR', 'Git sync failed', undefined, error));
  }
};

export const exportGitRelease = async (
  repoDir: string,
  targetReleaseDir: string,
  commitOrBranch: string,
  onLog?: (chunk: string) => void,
): Promise<Result<CommitInfo>> => {
  try {
    if (!isSafeGitRef(commitOrBranch)) {
      return err(
        createAppError('VALIDATION_ERROR', `Invalid git reference: "${commitOrBranch}"`),
      );
    }

    if (!fs.existsSync(targetReleaseDir)) {
      fs.mkdirSync(targetReleaseDir, { recursive: true });
    }

    onLog?.(`[Git] Archiving and extracting ${commitOrBranch} to release directory...\n`);

    // Stream git archive directly to tar extraction without invoking a shell
    const extractResult = await new Promise<Result<void>>((resolve) => {
      let settled = false;
      const gitChild = spawn('git', ['archive', commitOrBranch], {
        cwd: repoDir,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const tarChild = spawn('tar', ['-x', '-C', targetReleaseDir], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const finish = (result: Result<void>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        gitChild.kill('SIGKILL');
        tarChild.kill('SIGKILL');
        finish(err(createAppError('TIMEOUT', 'git archive | tar extraction timed out after 120s')));
      }, 120_000);

      // Guard against EPIPE when tar exits early
      tarChild.stdin.on('error', () => {});
      gitChild.stdout.on('error', () => {});
      gitChild.stdout.pipe(tarChild.stdin);

      let gitStderr = '';
      let tarStderr = '';

      gitChild.stderr.on('data', (d) => {
        const str = d.toString();
        gitStderr += str;
        onLog?.(str);
      });

      tarChild.stderr.on('data', (d) => {
        const str = d.toString();
        tarStderr += str;
        onLog?.(str);
      });

      let gitExited = false;
      let tarExited = false;
      let gitCode: number | null = null;
      let tarCode: number | null = null;

      const checkCompletion = () => {
        if (!gitExited || !tarExited) return;
        if (gitCode !== 0) {
          return finish(err(createAppError('INTERNAL_ERROR', `git archive failed: ${gitStderr}`)));
        }
        if (tarCode !== 0) {
          return finish(
            err(createAppError('INTERNAL_ERROR', `tar extraction failed: ${tarStderr}`)),
          );
        }
        finish(ok(undefined));
      };

      gitChild.on('close', (code) => {
        gitExited = true;
        gitCode = code;
        checkCompletion();
      });

      tarChild.on('close', (code) => {
        tarExited = true;
        tarCode = code;
        checkCompletion();
      });

      gitChild.on('error', (error) => {
        tarChild.kill('SIGKILL');
        finish(err(createAppError('INTERNAL_ERROR', `Failed to spawn git: ${error.message}`)));
      });

      tarChild.on('error', (error) => {
        gitChild.kill('SIGKILL');
        finish(err(createAppError('INTERNAL_ERROR', `Failed to spawn tar: ${error.message}`)));
      });
    });

    if (!extractResult.ok) {
      // Cross-platform fallback copy without spawning rsync
      onLog?.(`[Git Archive fallback] Copying release files directly...\n`);
      try {
        fs.cpSync(repoDir, targetReleaseDir, {
          recursive: true,
          filter: (src) => path.basename(src) !== '.git',
        });
      } catch {
        return err(extractResult.error);
      }
    }

    // Extract commit info using spawn array (no execSync shell string)
    const logRes = await runGitCommand(
      ['log', '-1', '--format=%H%n%h%n%an%n%B%n%ct', commitOrBranch],
      repoDir,
      {},
      10000,
    );
    if (!logRes.ok) return err(logRes.error);

    const commitInfoRaw = logRes.value.stdout.trim().split('\n');
    const commitInfo: CommitInfo = {
      hash: commitInfoRaw[0] || 'unknown',
      shortHash: commitInfoRaw[1] || 'unknown',
      author: commitInfoRaw[2] || 'System',
      message: commitInfoRaw.slice(3, -1).join('\n').trim() || 'Manual Deploy',
      date:
        (parseInt(commitInfoRaw[commitInfoRaw.length - 1] || '0', 10) ||
          Math.floor(Date.now() / 1000)) * 1000,
    };

    return ok(commitInfo);
  } catch (error) {
    return err(createAppError('INTERNAL_ERROR', 'Failed to export git release', undefined, error));
  }
};
