import { spawn } from 'node:child_process';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';

import { DEFAULT_AGENT, HOOKS_MODE, OVLD_BIN } from './config.mjs';

// ---------------------------------------------------------------- Codex status line
//
// `terminal.statusSurface` for Codex (0.171+, feature `tui_extensions_statusline`). Codex finds a
// statusline provider by a tool whose `_meta["openai/ui"].entrypoints` names a `statusline`
// resource, then polls `resources/read` on that URI with the displayed thread's state in
// `params._meta["com.openai/codex-statusline-state"]`: one read at a time, one second to answer,
// one second between reads, and an error or a timeout stops polling until the person reselects
// the provider. So a read never fails and never waits long:
//
// - The provider replaces Codex's built-in footer, so the read always renders the model, folder
//   and context from the state Codex sent, fresh on every read.
// - The Overlord segment comes from `ovld status-line --agent codex --native-session-id <thread>
//   --ui-tree`, the same local-only command Claude's status line runs (binding by the native
//   session index or the launch environment, never the working directory). Its answer is cached
//   per thread for STATUS_LINE_SEGMENT_TTL_MS; one command runs at a time per thread, and a read
//   waits at most STATUS_LINE_READ_BUDGET_MS for it before answering with the previous segment.

export const STATUS_LINE_ENABLED = DEFAULT_AGENT === 'codex' && !HOOKS_MODE;
export const STATUS_LINE_URI = 'ui://overlord/status-line';
export const STATUS_LINE_TOOL_NAME = 'overlord_status_line';
const STATUS_LINE_STATE_META = 'com.openai/codex-statusline-state';
const STATUS_LINE_SEGMENT_TTL_MS = 10_000;
const STATUS_LINE_READ_BUDGET_MS = 500;
const STATUS_LINE_COMMAND_TIMEOUT_MS = 5_000;
const STATUS_LINE_MAX_THREADS = 32;
const STATUS_LINE_MAX_ITEM_CHARS = 80;
const STATUS_LINE_MAX_SEGMENT_CHARS = 16_384;

export const statusLineTool = {
  name: STATUS_LINE_TOOL_NAME,
  title: 'Overlord mission',
  description:
    "Codex status line provider: shows the Overlord mission and objective bound to the thread in Codex's footer. Select it in /statusline. Calling it only returns this description.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
  _meta: {
    'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: STATUS_LINE_URI }] }
  }
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** threadKey -> { segment, at, pending } */
const statusLineSegments = new Map();

function boundedText(value, max = STATUS_LINE_MAX_ITEM_CHARS) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

function statusLineText(color, text) {
  return { type: 'text', props: { color }, children: [text] };
}

/** The built-in items the provider replaces: model and effort, folder, context left. */
function statusLineBaseItems(thread) {
  const items = [];
  const model = isPlainObject(thread.model) ? thread.model : {};
  const modelName = boundedText(model.display_name);
  if (modelName) {
    const effort = boundedText(model.reasoning_level, 16);
    items.push(statusLineText('status-model', effort ? `${modelName} ${effort}` : modelName));
  }
  const workspace = isPlainObject(thread.workspace) ? thread.workspace : {};
  if (typeof workspace.cwd === 'string' && workspace.cwd.trim()) {
    const folder = boundedText(path.basename(workspace.cwd.trim()) || workspace.cwd);
    if (folder) items.push(statusLineText('status-path', folder));
  }
  const context = isPlainObject(thread.usage?.context) ? thread.usage.context : {};
  const used = context.used_percentage;
  if (typeof used === 'number' && Number.isFinite(used)) {
    const left = Math.min(100, Math.max(0, Math.round(100 - used)));
    items.push(statusLineText('status-usage', `${left}% context left`));
  }
  return items;
}

/** Accept only what `ovld status-line --ui-tree` prints: `null` or one element object. */
function parseStatusLineSegment(stdout) {
  const text = String(stdout).trim();
  if (!text || text.length > STATUS_LINE_MAX_SEGMENT_CHARS) return null;
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) && typeof value.type === 'string' ? value : null;
  } catch {
    return null;
  }
}

function runStatusLineSegment(threadId) {
  return new Promise(resolve => {
    const argv = ['status-line', '--agent', DEFAULT_AGENT, '--ui-tree'];
    if (threadId) argv.push('--native-session-id', threadId);
    let child;
    try {
      child = spawn(OVLD_BIN, argv, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    let stdout = '';
    let settled = false;
    const finish = segment => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(segment);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, STATUS_LINE_COMMAND_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      if (stdout.length <= STATUS_LINE_MAX_SEGMENT_CHARS) stdout += data;
    });
    child.on('error', () => finish(null));
    child.on('close', code => finish(code === 0 ? parseStatusLineSegment(stdout) : null));
  });
}

/** The cached Overlord segment for a thread, refreshed in the background when it is old. */
async function statusLineSegment(threadId) {
  const key = threadId ?? '';
  let entry = statusLineSegments.get(key);
  if (!entry) {
    if (statusLineSegments.size >= STATUS_LINE_MAX_THREADS) {
      statusLineSegments.delete(statusLineSegments.keys().next().value);
    }
    entry = { segment: null, at: 0, pending: null };
    statusLineSegments.set(key, entry);
  }
  if (Date.now() - entry.at < STATUS_LINE_SEGMENT_TTL_MS) return entry.segment;
  if (!entry.pending) {
    const current = entry;
    current.pending = runStatusLineSegment(threadId).then(segment => {
      current.segment = segment;
      current.at = Date.now();
      current.pending = null;
    });
  }
  let budget;
  await Promise.race([
    entry.pending,
    new Promise(resolve => {
      budget = setTimeout(resolve, STATUS_LINE_READ_BUDGET_MS);
    })
  ]);
  clearTimeout(budget);
  return entry.segment;
}

/** The footer for one `resources/read`. Never throws. */
async function renderCodexStatusLine(params) {
  try {
    const state = isPlainObject(params?._meta?.[STATUS_LINE_STATE_META])
      ? params._meta[STATUS_LINE_STATE_META]
      : {};
    const thread = isPlainObject(state.thread) ? state.thread : {};
    const threadId =
      typeof thread.id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(thread.id)
        ? thread.id
        : null;
    const items = statusLineBaseItems(thread);
    const segment = await statusLineSegment(threadId);
    if (segment) items.push(segment);
    if (items.length === 0) return null;
    const children = [];
    for (const item of items) {
      if (children.length > 0) children.push(statusLineText('status-metadata', '·'));
      children.push(item);
    }
    return { type: 'row', props: { gap: 1, wrap: 'nowrap' }, children };
  } catch {
    return null;
  }
}

export async function handleStatusLineMethod(message) {
  if (message.method === 'resources/list') {
    return {
      resources: [
        {
          name: 'overlord-status-line',
          title: 'Overlord mission',
          uri: STATUS_LINE_URI,
          mimeType: 'application/json'
        }
      ]
    };
  }
  if (message.method === 'resources/templates/list') return { resourceTemplates: [] };
  if (message.method === 'resources/read') {
    if (message.params?.uri !== STATUS_LINE_URI) {
      throw Object.assign(new Error(`Unknown resource: ${String(message.params?.uri)}`), {
        code: -32002
      });
    }
    const tree = await renderCodexStatusLine(message.params);
    return {
      contents: [{ uri: STATUS_LINE_URI, mimeType: 'application/json', text: JSON.stringify(tree) }]
    };
  }
  return undefined;
}
