import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

/**
 * The path a write to `target` lands on: symlinks are followed to the end, including a chain
 * whose last link points at a file that does not exist yet (`realpathSync` rejects those).
 */
function followSymlinks(target: string): string {
  let current = target;
  // The kernel's own limit on nested links.
  for (let hops = 0; hops <= 40; hops += 1) {
    let link: string;
    try {
      link = readlinkSync(current);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // EINVAL: not a link. ENOENT: nothing there yet. Both are the file to write.
      if (code === 'EINVAL' || code === 'ENOENT') return current;
      throw error;
    }
    // A relative link is relative to the real directory holding it.
    current = path.resolve(realpathSync(path.dirname(current)), link);
  }
  throw new Error(`Too many levels of symbolic links: ${target}`);
}

/**
 * Replace a user-owned config file (`overlord.toml`, Claude `settings.json`, Codex
 * `config.toml`) atomically,
 * keeping its current permission bits; a new file is created owner-only. A symlinked file
 * (a dotfile manager's) is written through, so the link survives.
 */
export function writeFileAtomicallyPreservingMode(target: string, contents: string): void {
  const destination = followSymlinks(target);
  const mode = existsSync(destination) ? statSync(destination).mode & 0o777 : 0o600;
  mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode });
    // The umask applies to `mode` above; restore the existing bits exactly.
    chmodSync(temporary, mode);
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}
