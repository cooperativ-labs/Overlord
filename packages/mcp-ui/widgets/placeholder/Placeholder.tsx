import type { ObjectiveState, StatusType } from '@overlord/contract';
import { agentDisplayName } from '@overlord/presentation/agent-labels';
import { cn } from '@overlord/presentation/cn';
import { relativeTime } from '@overlord/presentation/format-date';
import { ObjectiveStateIcon } from '@overlord/presentation/objective-state';
import { OBJECTIVE_STATE_LABEL, STATUS_CONFIG } from '@overlord/presentation/status';
import { type ReactNode, useState } from 'react';

import type { HostRequestResult } from '../../src/bridge/host-bridge.tsx';
import {
  useCallServerTool,
  useHostBridge,
  useHostContext,
  useOpenLink,
  useRequestDisplayMode,
  useSendMessage,
  useToolResult,
  useUpdateModelContext
} from '../../src/bridge/host-bridge.tsx';
import {
  EmptyState,
  ErrorState,
  ExpiredSignIn,
  LoadingSkeleton,
  ReadOnlyNotice,
  StatusBanner,
  WidgetErrorView
} from '../../src/components/states.tsx';

/**
 * Foundations placeholder. It is served only by the preview server
 * (`scripts/preview-server.ts`) for the ext-apps basic-host, never by the hosted MCP
 * server. It shows what the host sent (theme, size, safe areas, platform, capabilities),
 * exercises each bridge feature, and draws the shared states.
 */

const STATUS_TYPES: StatusType[] = ['next', 'execute', 'review', 'complete', 'blocked'];
const OBJECTIVE_STATES: ObjectiveState[] = [
  'draft',
  'launching',
  'executing',
  'pending_delivery',
  'complete'
];

type PreviewData = {
  scenario?: string;
  generatedAt?: string;
  sample?: { title?: string; displayId?: string; agent?: string; statusType?: StatusType };
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('overflow-hidden rounded-lg border border-border bg-card', className)}>
      {children}
    </div>
  );
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline gap-3 px-3 py-1.5 text-[13px]">
      <span className="w-36 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 font-mono text-xs break-words">{value}</span>
    </div>
  );
}

function yes(value: boolean) {
  return value ? 'yes' : 'no';
}

export function Placeholder() {
  const bridge = useHostBridge();
  const host = useHostContext();
  const result = useToolResult<PreviewData>();
  const server = useCallServerTool();
  const modelContext = useUpdateModelContext();
  const message = useSendMessage();
  const link = useOpenLink();
  const displayMode = useRequestDisplayMode();
  const [log, setLog] = useState<string[]>([]);
  const [retrying, setRetrying] = useState(false);

  const note = (label: string, outcome: HostRequestResult) =>
    setLog(previous => [
      `${new Date().toLocaleTimeString()} ${label}: ${outcome.ok ? 'ok' : `refused (${outcome.error.message})`}`,
      ...previous.slice(0, 7)
    ]);

  const data = result.status === 'ready' ? result.structuredContent : null;
  const sample = data?.sample;
  const statusType = sample?.statusType ?? 'review';
  const status = STATUS_CONFIG[statusType];
  const StatusIcon = status.icon;
  const now = new Date().toISOString();
  const nextMode = displayMode.current === 'fullscreen' ? 'inline' : 'fullscreen';

  return (
    <main className="flex flex-col gap-4 p-3">
      <header className="flex flex-col gap-1">
        <span className="font-mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
          Overlord · widget foundations
        </span>
        <h1 className="m-0 text-lg font-semibold tracking-tight">Placeholder widget</h1>
        <p className="m-0 text-[13px] text-muted-foreground">
          Theme {host.theme}, {host.platform} platform, {host.displayMode} view. Switch the
          host&apos;s theme and this view follows without reloading.
        </p>
      </header>

      <Section title="Tool result">
        <Panel>
          {result.status === 'waiting' ? (
            <LoadingSkeleton label="Loading the preview result" rows={1} />
          ) : result.status === 'ready' ? (
            <div className="flex items-center gap-3 px-3 py-2.5">
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate font-medium">{sample?.title ?? 'Sample mission'}</span>
                <span className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="font-mono">{sample?.displayId ?? 'ovl:1'}</span>
                  <span
                    className={cn(
                      'inline-flex h-[18px] items-center gap-1 rounded-full px-1.5 font-medium',
                      status.bg,
                      status.text
                    )}
                  >
                    <StatusIcon aria-hidden="true" className="size-3" />
                    {status.label}
                  </span>
                  <span>{agentDisplayName(sample?.agent ?? 'claude')}</span>
                  {data?.generatedAt ? (
                    <span>{relativeTime(data.generatedAt, now, { immediate: 'just now' })}</span>
                  ) : null}
                </span>
              </span>
            </div>
          ) : result.status === 'cancelled' ? (
            <EmptyState title="Cancelled" description="The tool call was cancelled." />
          ) : (
            <WidgetErrorView error={result.error} title="Couldn't load the preview" />
          )}
        </Panel>
      </Section>

      <Section title="Shared presentation">
        <Panel className="flex flex-wrap gap-2 p-3">
          {STATUS_TYPES.map(type => {
            const style = STATUS_CONFIG[type];
            const Icon = style.icon;
            return (
              <span
                key={type}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                  style.bg,
                  style.text
                )}
              >
                <Icon aria-hidden="true" className="size-3" />
                {style.label}
              </span>
            );
          })}
        </Panel>
        <Panel className="flex flex-wrap gap-x-4 gap-y-2 p-3 text-[13px]">
          {OBJECTIVE_STATES.map(state => (
            <span key={state} className="inline-flex items-center gap-1.5">
              <ObjectiveStateIcon state={state} />
              {OBJECTIVE_STATE_LABEL[state]}
            </span>
          ))}
          <span className="inline-flex items-center gap-1.5">
            <ObjectiveStateIcon state="executing" blocked />
            Waiting on an answer
          </span>
        </Panel>
      </Section>

      <Section title="Host context">
        <Panel className="py-1">
          <Row label="Bridge" value={bridge.status} />
          <Row label="Theme" value={host.theme} />
          <Row label="Platform" value={host.platform} />
          <Row
            label="Display mode"
            value={`${host.displayMode} (offers ${host.availableDisplayModes.join(', ') || 'none'})`}
          />
          <Row label="Container" value={JSON.stringify(host.containerDimensions ?? null)} />
          <Row label="Safe area" value={JSON.stringify(host.safeAreaInsets)} />
          <Row label="Host fonts" value={host.fontSans ? 'host --font-sans' : 'system stack'} />
          <Row label="Locale" value={host.locale ?? '—'} />
          <Row
            label="Capabilities"
            value={`tools ${yes(server.supported)} · context ${yes(modelContext.supported)} · message ${yes(message.supported)} · links ${yes(link.supported)}`}
          />
        </Panel>
      </Section>

      <Section title="Bridge features">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="ov-button"
            disabled={!server.supported}
            onClick={async () => {
              const outcome = await server.call('overlord_preview_widget', { scenario: 'ready' });
              note('tools/call', outcome.ok ? { ok: true } : outcome);
            }}
          >
            Call server tool
          </button>
          <button
            type="button"
            className="ov-button"
            disabled={!modelContext.supported}
            onClick={async () =>
              note(
                'update-model-context',
                await modelContext.update({
                  text: 'The person is looking at the Overlord widget foundations placeholder.',
                  structuredContent: { selected: [] }
                })
              )
            }
          >
            Update model context
          </button>
          <button
            type="button"
            className="ov-button"
            disabled={!message.supported}
            onClick={async () =>
              note('message', await message.send('Tell me about the Overlord placeholder widget.'))
            }
          >
            Send message
          </button>
          <button
            type="button"
            className="ov-button"
            disabled={!link.supported}
            onClick={async () => note('open-link', await link.open('https://www.ovld.ai'))}
          >
            Open link
          </button>
          <button
            type="button"
            className="ov-button"
            disabled={!displayMode.isAvailable(nextMode)}
            onClick={async () =>
              note(`display-mode ${nextMode}`, await displayMode.request(nextMode))
            }
          >
            {nextMode === 'fullscreen' ? 'Fullscreen' : 'Back inline'}
          </button>
        </div>
        {log.length > 0 ? (
          <Panel className="py-1">
            {log.map((line, index) => (
              <div key={index} className="px-3 py-0.5 font-mono text-[11px] text-muted-foreground">
                {line}
              </div>
            ))}
          </Panel>
        ) : null}
      </Section>

      <Section title="Shared states">
        <div className="grid gap-3 sm:grid-cols-2">
          <Panel>
            <LoadingSkeleton label="Loading missions" />
          </Panel>
          <Panel>
            <EmptyState
              title="No open actions"
              description="Nothing needs you in this project right now."
            />
          </Panel>
          <Panel>
            <ErrorState
              title="Couldn't load the queue"
              message="Overlord did not answer in time."
              retrying={retrying}
              onRetry={() => {
                setRetrying(true);
                window.setTimeout(() => setRetrying(false), 1200);
              }}
            />
          </Panel>
          <Panel>
            <ExpiredSignIn />
            <ReadOnlyNotice>
              Read-only: this connection cannot change objectives, so the menus are shown as text.
            </ReadOnlyNotice>
          </Panel>
          <Panel className="sm:col-span-2">
            <StatusBanner>
              The queue changed somewhere else. Showing the current order; your move was not
              applied.
            </StatusBanner>
            <StatusBanner tone="warning">
              This started running before your change was saved.
            </StatusBanner>
          </Panel>
        </div>
      </Section>
    </main>
  );
}
