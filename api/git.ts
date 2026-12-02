import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";

export type GitProgressEvent = {
  method: string;
  stage: string;
  progress: number;
  processed: number;
  total: number;
};

export type GitProgressCallback = (event: GitProgressEvent) => void;

/**
 * Clone a remote into `destPath` as a bare repository. The base clone never
 * has a checked-out branch so any branch — including the default — can be
 * used in a worktree. After clone we rewrite the fetch refspec so that
 * subsequent `git fetch` updates `refs/remotes/origin/*` (not `refs/heads/*`),
 * which lets worktrees own their local branches without fetch conflicts.
 * A bare clone only populates `refs/heads/*`, so we fetch once to create the
 * `refs/remotes/origin/*` refs that new branches are based on.
 */
export async function cloneRepo(args: {
  remoteUrl: string;
  destPath: string;
  onProgress?: GitProgressCallback;
}): Promise<void> {
  await mkdir(dirname(args.destPath), { recursive: true });
  try {
    await simpleGit({ progress: args.onProgress }).clone(
      args.remoteUrl,
      args.destPath,
      ["--bare"],
    );
  } catch (err) {
    throw new Error(
      `Failed to clone ${args.remoteUrl} into ${args.destPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  await simpleGit(args.destPath).raw([
    "config",
    "remote.origin.fetch",
    "+refs/heads/*:refs/remotes/origin/*",
  ]);
  await fetchRepo({ repoPath: args.destPath, onProgress: args.onProgress });
}

/** Fetch the latest refs from `origin` into the bare base repo at `repoPath`. */
export async function fetchRepo(args: {
  repoPath: string;
  onProgress?: GitProgressCallback;
}): Promise<void> {
  await simpleGit({
    baseDir: args.repoPath,
    progress: args.onProgress,
  }).fetch("origin");
}

/**
 * Detect the default branch of the repo at `repoPath` by inspecting the
 * symbolic ref of `origin/HEAD`.
 */
export async function detectDefaultBranch(args: {
  repoPath: string;
}): Promise<string> {
  const out = await simpleGit(args.repoPath).raw([
    "ls-remote",
    "--symref",
    "origin",
    "HEAD",
  ]);
  const match = out.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m);
  if (!match) {
    throw new Error(
      `Could not detect default branch from origin in ${args.repoPath}`,
    );
  }
  return match[1]!;
}

/**
 * Create a worktree at `worktreePath` for `branchName`. If the branch
 * already exists locally or on the remote, it is checked out. Otherwise
 * a new branch is created from `origin/<defaultBranch>` — the local
 * `refs/heads/<defaultBranch>` is a snapshot from clone time and is never
 * updated by fetch.
 */
export async function addWorktree(args: {
  repoPath: string;
  worktreePath: string;
  branchName: string;
  defaultBranch: string;
}): Promise<void> {
  await mkdir(dirname(args.worktreePath), { recursive: true });
  const git = simpleGit(args.repoPath);
  // Drop registrations for worktrees whose directories were deleted (e.g. a
  // tool created one in a temp dir that's since been cleaned up); otherwise
  // git still considers their branches checked out. Prune skips locked
  // worktrees, so unlock the one holding our branch if its directory is gone.
  const stalePath = await findWorktreeForBranch(git, args.branchName);
  if (stalePath && !existsSync(stalePath)) {
    await git.raw(["worktree", "unlock", stalePath]).catch(() => {});
  }
  await git.raw(["worktree", "prune"]);
  const existingPath = await findWorktreeForBranch(git, args.branchName);
  if (existingPath) {
    throw new Error(
      `Branch '${args.branchName}' is already checked out in a worktree outside desk:\n` +
        `  ${existingPath}\n` +
        `Either work there (cd '${existingPath}'), or remove it and re-run:\n` +
        `  git -C '${args.repoPath}' worktree remove '${existingPath}'\n` +
        `(If it's locked, unlock it first with \`git worktree unlock\`.)`,
    );
  }
  if (await branchExistsAnywhere(git, args.branchName)) {
    await git.raw(["worktree", "add", args.worktreePath, args.branchName]);
  } else {
    await git.raw([
      "worktree",
      "add",
      "--no-track",
      "-b",
      args.branchName,
      args.worktreePath,
      `origin/${args.defaultBranch}`,
    ]);
  }
}

function canonicalize(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Path of the worktree that has `branchName` checked out, if any. */
async function findWorktreeForBranch(
  git: SimpleGit,
  branchName: string,
): Promise<string | null> {
  const out = await git.raw(["worktree", "list", "--porcelain"]);
  let path: string | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branchName}`) return path;
  }
  return null;
}

async function branchExistsAnywhere(
  git: SimpleGit,
  branchName: string,
): Promise<boolean> {
  const out = await git.raw([
    "for-each-ref",
    "--format=%(refname)",
    `refs/heads/${branchName}`,
    `refs/remotes/origin/${branchName}`,
  ]);
  return out.trim().length > 0;
}

/** True if `worktreePath` is already set up as a git worktree. */
export async function worktreeExists(args: {
  worktreePath: string;
}): Promise<boolean> {
  // A worktree's root contains a `.git` *file* pointing at the main repo;
  // a regular clone has `.git` as a directory. Require the file form so we
  // don't mistake a clone for a worktree.
  const dotGit = `${args.worktreePath}/.git`;
  if (!existsSync(dotGit)) return false;
  return statSync(dotGit).isFile();
}

/**
 * List all branches on `origin` for the repo at `repoPath`. Returns branch
 * names without the `refs/heads/` prefix.
 */
export async function listRemoteBranches(args: {
  repoPath: string;
}): Promise<string[]> {
  const out = await simpleGit(args.repoPath).raw([
    "ls-remote",
    "--heads",
    "origin",
  ]);
  const branches: string[] = [];
  for (const line of out.split("\n")) {
    const match = line.match(/^\S+\s+refs\/heads\/(.+)$/);
    if (match) branches.push(match[1]!);
  }
  return branches;
}

/**
 * If `cwd` is inside a desk-managed worktree, returns the parsed components
 * (with the branch name resolved via git, since the on-disk name is sanitized).
 * Returns `null` otherwise.
 */
export async function getCurrentWorktreeInfo(args: {
  deskHome: string;
  cwd: string;
}): Promise<
  { orgName: string; repoName: string; branchName: string } | null
> {
  // Canonicalize both paths so a deskHome under /tmp matches a cwd under
  // /private/tmp on macOS (and similar symlink situations on other systems).
  const worktreesRoot = canonicalize(`${args.deskHome}${sep}worktrees`);
  const cwd = canonicalize(args.cwd);
  const rel = relative(worktreesRoot, cwd);
  if (rel.startsWith("..") || rel === "" || rel.startsWith(sep)) {
    return null;
  }
  const parts = rel.split(sep);
  if (parts.length < 3) return null;
  const [orgName, repoName] = parts;
  if (!orgName || !repoName) return null;
  const worktreeRoot = `${worktreesRoot}${sep}${orgName}${sep}${repoName}${sep}${parts[2]}`;
  if (!(await worktreeExists({ worktreePath: worktreeRoot }))) return null;
  const branchName = (
    await simpleGit(worktreeRoot).raw(["branch", "--show-current"])
  ).trim();
  if (!branchName) return null;
  return { orgName, repoName, branchName };
}
