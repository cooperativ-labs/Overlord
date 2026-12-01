import { cn } from '@/lib/utils';

import { type DiffFile, type DiffLine, splitRows } from './diff-parse.ts';

export type DiffLayout = 'unified' | 'split';

const ROW_TONE: Record<DiffLine['kind'], string> = {
  add: 'bg-emerald-500/10',
  del: 'bg-red-500/10',
  context: '',
  meta: 'text-muted-foreground italic'
};

const SIGN: Record<DiffLine['kind'], string> = { add: '+', del: '−', context: ' ', meta: ' ' };

const SIGN_TONE: Record<DiffLine['kind'], string> = {
  add: 'text-emerald-700 dark:text-emerald-400',
  del: 'text-red-700 dark:text-red-400',
  context: 'text-muted-foreground',
  meta: 'text-muted-foreground'
};

function Gutter({ value }: { value: number | null }) {
  return (
    <span className="w-11 shrink-0 select-none pr-2 text-right text-muted-foreground">
      {value ?? ''}
    </span>
  );
}

function Cell({ line }: { line: DiffLine | null }) {
  if (!line) return <div className="min-w-0 flex-1 bg-muted/40" />;
  const number = line.kind === 'del' ? line.oldNumber : line.newNumber;
  return (
    <div className={cn('flex min-w-0 flex-1', ROW_TONE[line.kind])}>
      <Gutter value={number} />
      <span className={cn('w-4 shrink-0 text-center font-medium', SIGN_TONE[line.kind])}>
        {SIGN[line.kind]}
      </span>
      <span className="whitespace-pre-wrap break-all">{line.text}</span>
    </div>
  );
}

export function DiffFileView({
  file,
  layout,
  showHeader
}: {
  file: DiffFile;
  layout: DiffLayout;
  showHeader: boolean;
}) {
  return (
    <section aria-label={`Diff of ${file.path}`} className="font-mono text-xs leading-5">
      {showHeader && (
        <h3 className="flex items-baseline gap-2 border-b bg-muted/40 px-4 py-1.5 font-medium">
          <span className="min-w-0 break-all">{file.path}</span>
          <span className="text-emerald-700 dark:text-emerald-400">+{file.additions}</span>
          <span className="text-red-700 dark:text-red-400">−{file.deletions}</span>
        </h3>
      )}
      {file.binary && (
        <p className="px-4 py-2 font-sans text-muted-foreground">Binary file. No text diff.</p>
      )}
      {file.hunks.map((hunk, index) => (
        <div key={index}>
          <div className="border-y bg-muted/50 px-4 py-1 text-muted-foreground">
            <span className="whitespace-pre-wrap break-all">{hunk.header}</span>
          </div>
          {layout === 'unified'
            ? hunk.lines.map((line, lineIndex) => (
                <div key={lineIndex} className={cn('flex', ROW_TONE[line.kind])}>
                  <Gutter value={line.oldNumber} />
                  <Gutter value={line.newNumber} />
                  <span
                    className={cn('w-4 shrink-0 text-center font-medium', SIGN_TONE[line.kind])}
                  >
                    {SIGN[line.kind]}
                  </span>
                  <span className="min-w-0 whitespace-pre-wrap break-all">{line.text}</span>
                </div>
              ))
            : splitRows(hunk.lines).map((row, rowIndex) => (
                <div key={rowIndex} className="flex divide-x">
                  <Cell line={row.left} />
                  <Cell line={row.right} />
                </div>
              ))}
        </div>
      ))}
    </section>
  );
}

export function DiffLayoutToggle({
  value,
  onChange
}: {
  value: DiffLayout;
  onChange: (value: DiffLayout) => void;
}) {
  return (
    <div role="group" aria-label="Diff layout" className="inline-flex rounded-md bg-muted p-0.5">
      {(['unified', 'split'] as const).map(option => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cn(
            'rounded px-2.5 py-1 text-xs capitalize text-muted-foreground',
            value === option && 'bg-background font-semibold text-foreground shadow-sm'
          )}
        >
          {option}
        </button>
      ))}
    </div>
  );
}
