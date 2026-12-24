import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Version of the `overlord-cli` package that contains `filePath`, or null. */
export function readCliPackageVersion(filePath: string): string | null {
  let dir: string;
  try {
    dir = path.dirname(realpathSync(filePath));
  } catch {
    return null;
  }
  while (true) {
    const version = readVersionFrom(path.join(dir, 'package.json'));
    if (version) return version;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readVersionFrom(packageJsonPath: string): string | null {
  if (!existsSync(packageJsonPath)) return null;
  try {
    const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      name?: string;
      version?: string;
    };
    return manifest.name === 'overlord-cli' ? (manifest.version ?? null) : null;
  } catch {
    return null;
  }
}

export function getCliVersion(): string {
  const version = readCliPackageVersion(fileURLToPath(import.meta.url));
  if (!version) throw new Error('Cannot locate overlord-cli package.json');
  return version;
}

export function runVersionCommand({ json = false }: { json?: boolean } = {}): void {
  const version = getCliVersion();

  if (json) {
    console.log(JSON.stringify({ version, node: process.version }));
    return;
  }

  console.log(`Overlord CLI ${version}`);
}
