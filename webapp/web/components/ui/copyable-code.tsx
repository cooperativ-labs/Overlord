import { Check, Copy } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useCopyToClipboard } from '@/lib/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

export type CopyableCodeProps = {
  value: string;
  label?: string;
  description?: string;
  /**
   * `above` puts the label over a row of code + button. `header` puts the label
   * on the same row as the button, with the code on its own line underneath.
   */
  labelPosition?: 'above' | 'header';
  /** `compact` is the small field row; `comfortable` is the bordered, roomier code box. */
  size?: 'compact' | 'comfortable';
  /** Background of the `compact` code box. */
  surface?: 'background' | 'muted';
  /** Truncate long values to one line instead of wrapping. */
  truncate?: boolean;
  disabled?: boolean;
  className?: string;
};

/** A read-only code value with a Copy button and an optional label and description. */
export function CopyableCode({
  value,
  label,
  description,
  labelPosition = 'above',
  size = 'compact',
  surface = 'muted',
  truncate = true,
  disabled = false,
  className
}: CopyableCodeProps) {
  const { copied, copy } = useCopyToClipboard();

  async function handleCopy() {
    try {
      await copy(value);
    } catch {
      /* clipboard may be unavailable; the value stays visible to copy manually */
    }
  }

  const header = labelPosition === 'header' && label !== undefined;
  const codeClassName = cn(
    'font-mono text-xs',
    size === 'comfortable'
      ? 'rounded-md border bg-muted/60 px-3 py-2'
      : cn('rounded px-2 py-1.5', surface === 'background' ? 'bg-background' : 'bg-muted'),
    truncate && 'truncate',
    header ? 'block' : 'min-w-0 flex-1'
  );
  const buttonClassName = header
    ? 'h-7 shrink-0 gap-1.5 px-2 text-xs'
    : size === 'comfortable'
      ? 'h-8 shrink-0 gap-1.5'
      : 'h-8 shrink-0';

  const button = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={buttonClassName}
      onClick={() => void handleCopy()}
      disabled={disabled}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? 'Copied' : 'Copy'}
    </Button>
  );
  const code = <code className={codeClassName}>{value}</code>;

  if (!label && !description && !className) {
    return (
      <div className="flex items-center gap-2">
        {code}
        {button}
      </div>
    );
  }

  const spacing = size === 'comfortable' || header ? 'space-y-1.5' : 'space-y-1';

  return (
    <div className={cn(spacing, className)}>
      {header ? (
        <>
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">{label}</p>
            {button}
          </div>
          {code}
        </>
      ) : (
        <>
          {label ? <p className="text-xs text-muted-foreground">{label}</p> : null}
          <div className="flex items-center gap-2">
            {code}
            {button}
          </div>
        </>
      )}
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
    </div>
  );
}
