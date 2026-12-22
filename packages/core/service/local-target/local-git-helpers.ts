// Small shared helpers for the local-target Git bodies. This module has no
// local imports, so any local-target module (including the synchronous
// `worktree-git.ts` and `branch-status-git.ts`) can use it without creating an
// import cycle.

import path from 'node:path';

/**
 * One worktree block of `git worktree list --porcelain`, as Git printed it.
 * `branchRef` is the raw text after `branch ` (normally `refs/heads/<name>`);
 * `branch` is that ref without `refs/heads/`, or null when there is none.
 * Bare entries are kept and flagged so each caller decides how to treat them.
 */
export interface PorcelainWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  branchRef: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

/** Every worktree block in `git worktree list --porcelain` output, in Git's order. */
export function parseWorktreePorcelain(output: string): PorcelainWorktree[] {
  const entries: PorcelainWorktree[] = [];
  for (const block of output.split(/\n\n+/)) {
    const lines = block.split('\n');
    const pathLine = lines.find(line => line.startsWith('worktree '));
    if (!pathLine) continue;
    const branchRef = lines.find(line => line.startsWith('branch '))?.slice(7) ?? null;
    entries.push({
      path: pathLine.slice(9),
      head: lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? null,
      branch: branchRef ? branchRef.replace(/^refs\/heads\//, '') : null,
      branchRef,
      bare: lines.includes('bare'),
      detached: lines.includes('detached'),
      locked: lines.some(line => line === 'locked' || line.startsWith('locked ')),
      prunable: lines.some(line => line === 'prunable' || line.startsWith('prunable '))
    });
  }
  return entries;
}

/** True when `child` is `parent` or lies inside it. */
export function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** `1 file`, `2 files`. */
export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}
