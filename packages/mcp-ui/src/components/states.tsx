import { cn } from '@overlord/presentation/cn';
import { AlertCircle, Check, Info, Lock, LogIn } from 'lucide-react';
import type { ReactNode } from 'react';

import type { WidgetError } from '../bridge/result.ts';

/**
 * The shared states every Overlord widget uses (design board 5): loading, empty, error
 * with retry, expired sign-in, read-only degradation and the stale-write banner.
 */

/** Shown from mount until the tool result arrives; keeps about three rows of height. */
export function LoadingSkeleton({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div aria-busy="true" aria-label={label} role="status" className="flex flex-col gap-2 p-3">
      <div className="ov-skeleton h-3.5 w-2/5" />
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="ov-skeleton h-13" />
      ))}
    </div>
  );
}

/**
 * Nothing to show. A fully empty view names the scope it looked at, so an empty answer
 * is never read as "not loaded".
 */
export function EmptyState({ title, description }: { title: string; description?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1.5 px-3 py-6 text-center">
      <Check aria-hidden="true" className="size-4 text-emerald-700 dark:text-emerald-400" />
      <div className="font-medium">{title}</div>
      {description ? <div className="text-xs text-muted-foreground">{description}</div> : null}
    </div>
  );
}

/** A failed load or write, with retry when the caller offers one. */
export function ErrorState({
  title,
  message,
  onRetry,
  retrying = false,
  nothingChanged = true
}: {
  title: string;
  message: string;
  onRetry?: () => void;
  retrying?: boolean;
  nothingChanged?: boolean;
}) {
  return (
    <div role="alert" className="flex flex-col gap-2.5 px-3 py-3.5">
      <div className="flex items-start gap-2 text-red-700 dark:text-red-300">
        <AlertCircle aria-hidden="true" className="mt-px size-4 shrink-0" />
        <span className="font-medium">{title}</span>
      </div>
      <div className="text-[13px] text-muted-foreground">
        {message}
        {nothingChanged ? ' Nothing was changed.' : null}
      </div>
      {onRetry ? (
        <div>
          <button
            type="button"
            className="ov-button ov-button-primary"
            onClick={onRetry}
            disabled={retrying}
          >
            {retrying ? 'Trying again…' : 'Try again'}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The sign-in expired: the widget cannot fix this itself, so it says where to go. */
export function ExpiredSignIn() {
  return (
    <div role="alert" className="flex flex-col gap-2.5 px-3 py-3.5">
      <div className="flex items-center gap-2 font-medium">
        <LogIn aria-hidden="true" className="size-4 shrink-0" />
        Sign in to Overlord again
      </div>
      <div className="text-[13px] text-muted-foreground">
        The connection expired. Reconnect the Overlord connector in this app&apos;s settings, then
        ask again.
      </div>
    </div>
  );
}

/**
 * Permission or host gap: controls degrade to text instead of the list disappearing.
 */
export function ReadOnlyNotice({ children }: { children: ReactNode }) {
  return (
    <div
      role="note"
      className="flex items-start gap-2 bg-amber-500/18 px-3 py-2.5 text-xs text-amber-900 dark:bg-amber-500/15 dark:text-amber-300"
    >
      <Lock aria-hidden="true" className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

export const BANNER_TONES = {
  info: 'bg-sky-500/14 text-sky-800 dark:text-sky-300',
  warning: 'bg-amber-500/18 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300',
  danger: 'bg-red-500/10 text-red-800 dark:bg-red-500/16 dark:text-red-300'
} as const;

/**
 * Says why the row shows something other than what was picked: a stale write, a
 * dispatch race, a refusal. Every write ends on what the server holds.
 */
export function StatusBanner({
  tone = 'info',
  children,
  className
}: {
  tone?: keyof typeof BANNER_TONES;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="status"
      className={cn(
        'flex items-start gap-2 px-3 py-2.5 text-[13px]',
        BANNER_TONES[tone],
        className
      )}
    >
      <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

/** Picks the board 5 state for a failure. */
export function WidgetErrorView({
  error,
  title,
  onRetry,
  retrying
}: {
  error: WidgetError;
  title: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  if (error.kind === 'expired_sign_in') return <ExpiredSignIn />;
  if (error.kind === 'forbidden') {
    return <ReadOnlyNotice>{error.message || 'This connection cannot do that.'}</ReadOnlyNotice>;
  }
  return (
    <ErrorState
      title={title}
      message={
        error.kind === 'unavailable'
          ? 'Overlord did not answer in time.'
          : error.message || 'Overlord could not complete this request.'
      }
      {...(onRetry ? { onRetry } : {})}
      {...(retrying !== undefined ? { retrying } : {})}
    />
  );
}
