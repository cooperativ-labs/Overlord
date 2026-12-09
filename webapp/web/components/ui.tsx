import {
  type ButtonHTMLAttributes,
  type ComponentProps,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes
} from 'react';

import { Badge as ShadcnBadge } from '@/components/ui/badge';
import { Button as ShadcnButton } from '@/components/ui/button';
import { Card as ShadcnCard } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

// ---- Status / priority vocab → presentation ------------------------------
// Shared with the MCP Apps widgets through @overlord/presentation.

export {
  OBJECTIVE_STATE_LABEL,
  STATUS_CONFIG,
  STATUS_LABEL,
  statusClasses,
  type StatusStyle
} from '@overlord/presentation/status';

// ---- Primitives (shadcn-backed app wrappers) ------------------------------

export function Badge({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <ShadcnBadge variant="outline" className={cn('rounded-full ring-1 ring-inset', className)}>
      {children}
    </ShadcnBadge>
  );
}

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

const buttonVariantMap: Record<ButtonVariant, ComponentProps<typeof ShadcnButton>['variant']> = {
  primary: 'default',
  secondary: 'secondary',
  ghost: 'ghost',
  danger: 'destructive'
};

export function Button({
  variant = 'secondary',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return <ShadcnButton variant={buttonVariantMap[variant]} className={className} {...props} />;
}

export function Card({
  children,
  className = '',
  onClick
}: {
  children: ReactNode;
  className?: string;
  onClick?: () => void;
}) {
  return (
    <ShadcnCard
      onClick={onClick}
      className={cn(onClick && 'cursor-pointer transition hover:ring-primary/50', className)}
    >
      {children}
    </ShadcnCard>
  );
}

export function TextInput(props: InputHTMLAttributes<HTMLInputElement>) {
  const { className = '', ...rest } = props;
  return <Input className={className} {...rest} />;
}

export function TextArea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const { className = '', ...rest } = props;
  return <Textarea className={className} {...rest} />;
}

export function EmptyState({
  title,
  hint,
  action
}: {
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border px-6 py-12 text-center">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {hint && <p className="max-w-sm text-xs text-muted-foreground">{hint}</p>}
      {action}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-border border-t-primary" />
      {label ?? 'Loading…'}
    </div>
  );
}

// Inline click-to-edit text now lives in its own component; import it from
// `./InlineEditField` (exported as `InlineEditField`, with an `EditableText`
// backwards-compatible alias).
