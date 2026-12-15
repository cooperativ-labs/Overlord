import { AlertTriangle, CheckCircle2, Clock, FileText, ShieldCheck } from 'lucide-react';
import { type ReactNode } from 'react';

import { useToolResult } from '../../src/bridge/host-bridge.tsx';
import { EmptyState, LoadingSkeleton, WidgetErrorView } from '../../src/components/states.tsx';

import { type DeliverySummaryView, deliveryView } from './model.ts';

const FILE_LIMIT = 12;

function Row({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex gap-2.5 px-3 py-2.5">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{title}</span>
        {children}
      </div>
    </div>
  );
}

function SummaryRow({ summary }: { summary: DeliverySummaryView }) {
  const Icon =
    summary.tone === 'ok' ? CheckCircle2 : summary.tone === 'warning' ? AlertTriangle : Clock;
  const color = summary.tone === 'ok' ? 'text-emerald-600' : 'text-amber-600';
  return (
    <Row icon={<Icon aria-hidden="true" className={`size-4 ${color}`} />} title={summary.headline}>
      {summary.detail ? (
        <span className="text-[13px] text-muted-foreground">{summary.detail}</span>
      ) : null}
      {summary.closedItems > 0 ? (
        <span className="text-[13px] text-muted-foreground">
          {summary.closedItems} open item{summary.closedItems === 1 ? '' : 's'} closed
        </span>
      ) : null}
      {summary.warnings.map((warning, index) => (
        <span key={index} className="text-[13px] break-words text-amber-700">
          {warning}
        </span>
      ))}
    </Row>
  );
}

/** What a delivery produced, in plain language, with identifiers and agent text tucked away. */
export function DeliveryResult() {
  const result = useToolResult();
  if (result.status === 'waiting') return <LoadingSkeleton label="Loading delivery" rows={2} />;
  if (result.status === 'cancelled') {
    return <EmptyState title="Cancelled" description="The delivery was cancelled." />;
  }
  if (result.status === 'bridge_failed' || result.status === 'error') {
    return <WidgetErrorView error={result.error} title="Couldn't load the delivery" />;
  }
  const view = deliveryView(result.structuredContent);
  if (!view) {
    return <EmptyState title="Nothing to show" description="Overlord returned an empty result." />;
  }

  return (
    <section aria-label="Delivery result" className="flex flex-col divide-y divide-border">
      <header className="flex items-center gap-2 px-3 py-2.5">
        <CheckCircle2 aria-hidden="true" className="size-5 text-emerald-600" />
        <h1 className="m-0 min-w-0 flex-1 text-sm font-semibold">
          {view.replayed ? 'Delivery already accepted' : 'Delivered'}
        </h1>
      </header>

      {view.summary ? <SummaryRow summary={view.summary} /> : null}

      {view.report ? (
        <Row
          icon={<ShieldCheck aria-hidden="true" className="size-4 text-emerald-600" />}
          title={view.report.sealed ? 'Report sealed' : 'Report draft saved'}
        >
          <span className="text-[13px] text-muted-foreground">
            {view.report.entries} entr{view.report.entries === 1 ? 'y' : 'ies'}
            {view.report.revision !== null ? ` · revision ${view.report.revision}` : ''}
          </span>
        </Row>
      ) : null}

      {view.changedFiles.length > 0 ? (
        <Row
          icon={<FileText aria-hidden="true" className="size-4 text-muted-foreground" />}
          title={`${view.changedFiles.length} file${view.changedFiles.length === 1 ? '' : 's'} changed`}
        >
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono text-xs">
            {view.changedFiles.slice(0, FILE_LIMIT).map(path => (
              <li key={path} className="break-all">
                {path}
              </li>
            ))}
            {view.changedFiles.length > FILE_LIMIT ? (
              <li className="text-muted-foreground">
                {view.changedFiles.length - FILE_LIMIT} more not shown
              </li>
            ) : null}
          </ul>
        </Row>
      ) : null}

      {view.ids.length > 0 ? (
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-3 py-2.5 text-xs">
          {view.ids.map(id => (
            <div key={id.label} className="col-span-2 grid grid-cols-subgrid">
              <dt className="text-muted-foreground">{id.label}</dt>
              <dd className="m-0 font-mono break-all select-all">{id.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {view.instruction ? (
        <details className="px-3 py-2 text-[13px]">
          <summary className="cursor-pointer text-muted-foreground">Agent instruction</summary>
          <p className="mt-1.5 mb-0 break-words whitespace-pre-wrap">{view.instruction}</p>
        </details>
      ) : null}
    </section>
  );
}
