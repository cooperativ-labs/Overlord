import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A stand-in `@overlord/mcp-ui` dist, so tests do not depend on the widget build. */
export function stubWidgetDist(): string {
  const dist = mkdtempSync(path.join(os.tmpdir(), 'ovld-widgets-'));
  for (const name of [
    'structured-result',
    'mission-cards',
    'project-missions',
    'action-items',
    'objective-queue'
  ]) {
    writeFileSync(path.join(dist, `${name}.html`), `<!doctype html><title>${name}</title>`);
  }
  return dist;
}
