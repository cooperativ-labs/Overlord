import { relativeTime } from '@overlord/presentation/format-date';
import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import {
  useCallServerTool,
  useHostBridge,
  useToolInput,
  useToolResult
} from '../../src/bridge/host-bridge.tsx';
import type { WidgetError } from '../../src/bridge/result.ts';
import { EmptyState, LoadingSkeleton, WidgetErrorView } from '../../src/components/states.tsx';

import { type ResultField, resultFields } from './fields.ts';

/**
 * The generic result view for Overlord tools that do not have a purpose-built widget
 * yet. It renders the tool's own structured content as labelled fields, and offers
 * Refresh only for a read-only tool when the host can proxy tool calls.
 */
export function StructuredResult() {
  const result = useToolResult();
  const input = useToolInput();
  const { hostContext } = useHostBridge();
  const server = useCallServerTool();
  const tool = hostContext?.toolInfo?.tool;
  const title = tool?.title ?? tool?.annotations?.title ?? 'Overlord result';
  const canRefresh = server.supported && tool?.annotations?.readOnlyHint === true;

  const [refreshed, setRefreshed] = useState<Record<string, unknown> | null>(null);
  const [refreshError, setRefreshError] = useState<WidgetError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date().toISOString());

  useEffect(() => {
    if (result.status === 'ready') setUpdatedAt(new Date().toISOString());
  }, [result.status]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date().toISOString()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const refresh = useCallback(async () => {
    if (!tool || !canRefresh) return;
    setRefreshing(true);
    const outcome = await server.call(tool.name, input ?? {});
    setRefreshing(false);
    if (outcome.ok) {
      setRefreshed(outcome.structuredContent ?? {});
      setRefreshError(null);
      setUpdatedAt(new Date().toISOString());
      setNow(new Date().toISOString());
    } else {
      setRefreshError(outcome.error);
    }
  }, [canRefresh, input, server, tool]);

  if (result.status === 'waiting') return <LoadingSkeleton label={`Loading ${title}`} />;
  if (result.status === 'cancelled') {
    return (
      <EmptyState
        title="Cancelled"
        description="The request was cancelled before Overlord answered."
      />
    );
  }
  if (result.status === 'bridge_failed' || result.status === 'error') {
    return <WidgetErrorView error={result.error} title={`Couldn't load ${title.toLowerCase()}`} />;
  }

  const data = refreshed ?? result.structuredContent;
  const fields = resultFields(data);

  return (
    <section aria-label={title} className="flex flex-col">
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <h1 className="m-0 min-w-0 flex-1 truncate text-sm font-semibold">{title}</h1>
        {updatedAt ? (
          <span className="text-xs text-muted-foreground">
            Updated {relativeTime(updatedAt, now, { immediate: 'just now' })}
          </span>
        ) : null}
        {canRefresh ? (
          <button
            type="button"
            className="ov-button"
            onClick={() => void refresh()}
            disabled={refreshing}
            aria-label="Refresh"
          >
            <RefreshCw
              aria-hidden="true"
              className={refreshing ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'}
            />
            <span className="max-sm:sr-only">Refresh</span>
          </button>
        ) : null}
      </header>
      {refreshError ? (
        <WidgetErrorView
          error={refreshError}
          title="Couldn't refresh"
          onRetry={() => void refresh()}
          retrying={refreshing}
        />
      ) : null}
      {fields.length === 0 ? (
        <EmptyState title="Nothing to show" description="Overlord returned an empty result." />
      ) : (
        <dl className="m-0 flex flex-col divide-y divide-border">
          {fields.map(field => (
            <Field key={field.key} field={field} />
          ))}
        </dl>
      )}
    </section>
  );
}

function Field({ field }: { field: ResultField }) {
  return (
    <div className="flex flex-col gap-0.5 px-3 py-2">
      <dt className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        {field.label}
      </dt>
      <dd className="m-0 min-w-0">
        {field.kind === 'text' ? (
          <span className="break-words">{field.text}</span>
        ) : field.kind === 'list' ? (
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {field.items.map((item, index) => (
              <li key={index} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <span className="min-w-0 font-medium break-words">{item.primary}</span>
                {item.secondary ? (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {item.secondary}
                  </span>
                ) : null}
              </li>
            ))}
            {field.more > 0 ? (
              <li className="text-xs text-muted-foreground">{field.more} more not shown</li>
            ) : null}
          </ul>
        ) : (
          <pre className="m-0 max-h-60 overflow-auto font-mono text-xs whitespace-pre-wrap break-words">
            {field.json}
          </pre>
        )}
      </dd>
    </div>
  );
}
