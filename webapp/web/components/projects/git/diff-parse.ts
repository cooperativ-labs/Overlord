export type DiffLineKind = 'context' | 'add' | 'del' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  oldNumber: number | null;
  newNumber: number | null;
  text: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function pathFromHeader(header: string): string {
  const body = header.replace(/^diff --git a\//, '');
  const half = (body.length - 3) / 2;
  if (Number.isInteger(half) && body.slice(half, half + 3) === ' b/') return body.slice(0, half);
  const split = body.lastIndexOf(' b/');
  return split >= 0 ? body.slice(split + 3) : body;
}

/** Parse a unified `git diff` into files and hunks with line numbers. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = { path: pathFromHeader(raw), binary: false, additions: 0, deletions: 0, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    const match = HUNK.exec(raw);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (raw.startsWith('+++ b/')) file.path = raw.slice(6);
      else if (raw.startsWith('Binary files ')) file.binary = true;
      continue;
    }
    if (raw.startsWith('+')) {
      hunk.lines.push({ kind: 'add', oldNumber: null, newNumber: newLine++, text: raw.slice(1) });
      file.additions += 1;
    } else if (raw.startsWith('-')) {
      hunk.lines.push({ kind: 'del', oldNumber: oldLine++, newNumber: null, text: raw.slice(1) });
      file.deletions += 1;
    } else if (raw.startsWith(' ')) {
      hunk.lines.push({
        kind: 'context',
        oldNumber: oldLine++,
        newNumber: newLine++,
        text: raw.slice(1)
      });
    } else if (raw.startsWith('\\')) {
      hunk.lines.push({ kind: 'meta', oldNumber: null, newNumber: null, text: raw });
    }
  }
  return files;
}

export interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** Pair a hunk's deletions with the additions that replace them for side-by-side display. */
export function splitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.kind === 'context' || line.kind === 'meta') {
      rows.push({ left: line, right: line });
      index += 1;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (index < lines.length && lines[index]!.kind === 'del') removed.push(lines[index++]!);
    while (index < lines.length && lines[index]!.kind === 'add') added.push(lines[index++]!);
    for (let pair = 0; pair < Math.max(removed.length, added.length); pair += 1) {
      rows.push({ left: removed[pair] ?? null, right: added[pair] ?? null });
    }
  }
  return rows;
}
