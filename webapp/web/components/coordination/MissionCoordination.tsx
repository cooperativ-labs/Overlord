import type {
  CoordinationAttentionItemDto,
  CoordinationMessageDto,
  CoordinationThreadDto,
  OwnedOrchestrationDto
} from '@overlord/contract/api';
import { Bot, KeyRound, RefreshCw, ShieldOff } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { formatDateTime } from '../../lib/format-date.ts';
import {
  useMissionAttention,
  useMissionCoordination,
  useReissueCoordinator,
  useRevokeCoordinator
} from '../../lib/queries.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui.tsx';
import { CopyableCode } from '../ui/copyable-code.tsx';

/** Message kinds with a fixed label. Anything else is untrusted and shows as a note. */
const KIND_LABEL: Record<string, string> = {
  note: 'Note',
  question: 'Question',
  answer: 'Answer',
  guidance: 'Guidance',
  intervention_request: 'Intervention request'
};

export function messageKindLabel(kind: string): string {
  return Object.hasOwn(KIND_LABEL, kind) ? KIND_LABEL[kind]! : 'Note';
}

const AUTHOR_LABEL: Record<CoordinationMessageDto['author'], string> = {
  coordinator: 'Coordinator agent',
  worker: 'Worker agent'
};

/** Read state from the recipient's side, in the order receipts are recorded. */
const WAKE_LABEL: Record<NonNullable<CoordinationMessageDto['wakeStatus']>, string> = {
  pending: 'Alert pending',
  sent: 'Alert sent',
  failed: 'Alert failed',
  uncertain: 'Alert unconfirmed',
  cancelled: 'Alert cancelled',
  runner_unavailable: 'Mac runner unavailable or out of date',
  account_changed: 'Claude account changed'
};

export function messageReadState(message: CoordinationMessageDto): string {
  const reader = message.author === 'coordinator' ? 'worker' : 'coordinator';
  if (message.acknowledgedAt) return `Acknowledged by ${reader}`;
  if (message.fetchedAt) return `Read by ${reader}`;
  if (message.undeliverableAt) return 'Undeliverable';
  return `Unread by ${reader}`;
}

/**
 * The owner's read-only view of agent conversations (ADR 0178). The server
 * decides visibility: the owner's web session receives threads; every other
 * member sees only that a coordinated run exists. With `objectiveId` it shows
 * only that objective's threads and nothing for anyone else.
 */
export function MissionCoordination({
  missionId,
  objectiveId
}: {
  missionId: string;
  objectiveId?: string;
}) {
  const query = useMissionCoordination(missionId);
  const scoped = objectiveId !== undefined;
  // Only the owner receives orchestrations, so only the owner asks for the list.
  const attention = useMissionAttention(
    missionId,
    !scoped && (query.data?.orchestrations.length ?? 0) > 0
  );

  if (query.isPending) {
    if (scoped) return null;
    return (
      <Section>
        <p className="text-sm text-(--color-ink-dim)" role="status">
          Loading agent coordination…
        </p>
      </Section>
    );
  }
  if (query.isError) {
    return (
      <Section>
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          <span>Could not load agent coordination: {query.error.message}</span>
          <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => void query.refetch()}>
            <RefreshCw className="size-3" aria-hidden /> Retry
          </Button>
        </div>
      </Section>
    );
  }

  const { coordinated, orchestrations } = query.data;
  const visible = scoped
    ? orchestrations
        .map(orchestration => ({
          ...orchestration,
          threads: orchestration.threads.filter(thread => thread.objectiveId === objectiveId)
        }))
        .filter(orchestration => orchestration.threads.length > 0)
    : orchestrations;

  if (visible.length === 0) {
    if (scoped || !coordinated) return null;
    return (
      <Section>
        <p className="text-sm text-(--color-ink-dim)" data-coordination-flag="">
          A coordinating agent runs objectives in this mission. Only the member who started it can
          read the agent conversations.
        </p>
      </Section>
    );
  }

  return (
    <Section>
      <p className="text-xs text-(--color-ink-dim)">
        Read-only. Every message below was written by an agent, not by a person. Nothing here
        approves or answers anything.
      </p>
      {scoped ? null : <NeedsAttention query={attention} />}
      {visible.map(orchestration => (
        <OrchestrationCard
          key={orchestration.orchestrationId}
          missionId={missionId}
          orchestration={orchestration}
          showControls={!scoped}
        />
      ))}
    </Section>
  );
}

function Section({ children }: { children: ReactNode }) {
  return (
    <section className="grid min-w-0 gap-3" aria-label="Agent coordination">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-(--color-ink-dim)">
        Agent coordination
      </h2>
      {children}
    </section>
  );
}

function OrchestrationCard({
  missionId,
  orchestration,
  showControls
}: {
  missionId: string;
  orchestration: OwnedOrchestrationDto;
  showControls: boolean;
}) {
  return (
    <div
      className="grid min-w-0 gap-3 rounded-md border border-(--color-border) bg-(--color-surface-1) p-3"
      data-orchestration-state={orchestration.state}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <Bot className="size-4 shrink-0 text-(--color-ink-dim)" aria-hidden />
          <span className="font-medium">Coordinator</span>
          <StateBadge orchestration={orchestration} />
        </div>
        <span className="text-xs text-(--color-ink-dim)">
          Started {formatDateTime(orchestration.createdAt)}
          {orchestration.lastUsedAt
            ? ` · last active ${formatDateTime(orchestration.lastUsedAt)}`
            : ''}
        </span>
      </div>
      {orchestration.state === 'closed' && orchestration.closedAt ? (
        <p className="text-xs text-(--color-ink-dim)">
          Closed {formatDateTime(orchestration.closedAt)}. It can no longer send messages or launch
          objectives. The history stays readable.
        </p>
      ) : null}
      {orchestration.state === 'revoked' && orchestration.revokedAt ? (
        <p className="text-xs text-(--color-ink-dim)">
          Revoked {formatDateTime(orchestration.revokedAt)}. Its key and its workers' mailbox access
          no longer work. The history stays readable.
        </p>
      ) : null}
      {showControls ? (
        <CoordinatorControls missionId={missionId} orchestration={orchestration} />
      ) : null}
      {orchestration.threads.length === 0 ? (
        <p className="text-sm text-(--color-ink-dim)">No coordinated objectives yet.</p>
      ) : (
        orchestration.threads.map(thread => <Thread key={thread.threadId} thread={thread} />)
      )}
    </div>
  );
}

function StateBadge({ orchestration }: { orchestration: OwnedOrchestrationDto }) {
  const label =
    orchestration.state === 'open'
      ? 'Open'
      : orchestration.state === 'closed'
        ? 'Closed'
        : 'Revoked';
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-[11px] ring-1 ring-inset',
        orchestration.state === 'open'
          ? 'ring-(--color-border) text-(--color-ink)'
          : 'ring-(--color-border) text-(--color-ink-dim)'
      )}
    >
      {label}
    </span>
  );
}

/** Revoke and reissue through the existing owner operations. A new key is shown once. */
function CoordinatorControls({
  missionId,
  orchestration
}: {
  missionId: string;
  orchestration: OwnedOrchestrationDto;
}) {
  const reissue = useReissueCoordinator(missionId);
  const revoke = useRevokeCoordinator(missionId);
  const [confirming, setConfirming] = useState<'revoke' | 'reissue' | null>(null);
  const issued =
    reissue.data && reissue.data.orchestrationId === orchestration.orchestrationId
      ? reissue.data
      : null;

  if (orchestration.state === 'revoked') return null;
  const pending = reissue.isPending || revoke.isPending;
  const error = reissue.error ?? revoke.error;

  return (
    <div className="grid gap-2">
      {issued ? (
        <div className="grid gap-2 rounded-md border border-(--color-border) p-2" role="status">
          <CopyableCode
            value={issued.coordinatorKey}
            label="New coordinator key"
            description="Shown once. Copy it now and give it to the coordinating agent. The previous key no longer works."
            truncate={false}
          />
          <div>
            <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => reissue.reset()}>
              Done
            </Button>
          </div>
        </div>
      ) : null}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>
            {confirming === 'revoke'
              ? 'Revoke this coordinator? Its key, its workers’ mailbox access and any waits stop working. Running work is not cancelled.'
              : 'Issue a new key? The current key stops working at once.'}
          </span>
          <Button
            variant={confirming === 'revoke' ? 'danger' : 'primary'}
            className="h-7 px-2 text-xs"
            disabled={pending}
            onClick={() => {
              const action = confirming;
              setConfirming(null);
              if (action === 'revoke') revoke.mutate(orchestration.orchestrationId);
              else
                reissue.mutate({
                  orchestrationId: orchestration.orchestrationId,
                  generation: orchestration.generation
                });
            }}
          >
            {confirming === 'revoke' ? 'Revoke' : 'Issue new key'}
          </Button>
          <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => setConfirming(null)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {orchestration.state === 'open' ? (
            <Button
              variant="secondary"
              className="h-7 gap-1 px-2 text-xs"
              disabled={pending}
              onClick={() => setConfirming('reissue')}
            >
              <KeyRound className="size-3" aria-hidden /> Issue new key
            </Button>
          ) : null}
          <Button
            variant="ghost"
            className="h-7 gap-1 px-2 text-xs"
            disabled={pending}
            onClick={() => setConfirming('revoke')}
          >
            <ShieldOff className="size-3" aria-hidden /> Revoke coordinator
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}

function Thread({ thread }: { thread: CoordinationThreadDto }) {
  const title =
    thread.objectiveTitle && thread.objectiveTitle.trim() !== ''
      ? thread.objectiveTitle
      : 'Untitled objective';
  return (
    <div className="grid min-w-0 gap-2" data-thread-id={thread.threadId}>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-(--color-ink)">{title}</span>
        {thread.objectiveDisplayKey ? (
          <span className="font-mono text-(--color-ink-dim)">{thread.objectiveDisplayKey}</span>
        ) : null}
        <span className="text-(--color-ink-dim)">Run {thread.requestStatus}</span>
        {thread.completionWakeStatus && (
          <span className="text-(--color-ink-dim)">
            {thread.completionHeld
              ? 'Alert held until turn ends'
              : WAKE_LABEL[thread.completionWakeStatus]}
          </span>
        )}
        {thread.unansweredCount > 0 ? (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
            {thread.unansweredCount} unanswered
          </span>
        ) : null}
      </div>
      {thread.omittedCount > 0 ? (
        <p className="text-xs text-(--color-ink-dim)">
          {thread.omittedCount} earlier messages are not shown.
        </p>
      ) : null}
      {thread.messages.length === 0 ? (
        <p className="text-sm text-(--color-ink-dim)">No messages yet.</p>
      ) : (
        <ol className="grid min-w-0 gap-2">
          {thread.messages.map(message => (
            <Message key={message.messageId} message={message} />
          ))}
        </ol>
      )}
    </div>
  );
}

function Message({ message }: { message: CoordinationMessageDto }) {
  return (
    <li
      className="grid min-w-0 gap-1 rounded-md border border-dashed border-(--color-border) bg-muted/40 p-2"
      data-message-author={message.author}
      data-escalation-reference={message.escalationReference ?? undefined}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <Bot className="size-3 shrink-0 text-(--color-ink-dim)" aria-hidden />
        <span className="font-medium">
          {message.completion ? 'Overlord' : AUTHOR_LABEL[message.author]}
        </span>
        {message.completion ? null : (
          <span className="rounded bg-muted px-1.5 text-[11px] uppercase tracking-wide text-(--color-ink-dim)">
            Agent-written
          </span>
        )}
        <span className="text-(--color-ink-dim)">
          {message.completion ? 'Delivery accepted' : messageKindLabel(message.kind)}
        </span>
        {message.blocking ? <span className="text-(--color-ink-dim)">Blocking</span> : null}
        {message.escalationReference ? (
          <span
            className="rounded-full bg-amber-100 px-2 py-0.5 font-mono text-[11px] text-amber-900 dark:bg-amber-900/40 dark:text-amber-200"
            title="The reference shown on the human request for this question"
          >
            {message.escalationReference}
          </span>
        ) : null}
        <time className="text-(--color-ink-dim)" dateTime={message.storedAt}>
          {formatDateTime(message.storedAt)}
        </time>
      </div>
      {/* Untrusted agent text: plain, escaped text only. Never markdown, links or actions. */}
      <pre className="min-w-0 whitespace-pre-wrap break-words font-sans text-sm text-(--color-ink)">
        {message.body}
      </pre>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-(--color-ink-dim)">
        <span>{messageReadState(message)}</span>
        {message.pollingOnly && <span>Polling only</span>}
        {message.wakeStatus && (
          <span>
            {message.held ? 'Alert held until turn ends' : WAKE_LABEL[message.wakeStatus]}
          </span>
        )}
        {message.unanswered ? (
          <span className="font-medium text-amber-800 dark:text-amber-300">Unanswered</span>
        ) : message.answeredAt ? (
          <span>Answered {formatDateTime(message.answeredAt)}</span>
        ) : null}
        {message.escalatedAt ? (
          <span>
            Escalated to a human {formatDateTime(message.escalatedAt)}
            {message.escalationReference ? ` as ${message.escalationReference}` : ''}
          </span>
        ) : null}
      </div>
    </li>
  );
}

const ATTENTION_LABEL: Record<CoordinationAttentionItemDto['attention'], string> = {
  escalation: 'Escalated to you',
  idle_notice: 'Worker idle',
  awaiting_reply: 'Awaiting agent reply'
};

/** Scrolls to the open request card for `requestId` and focuses it. False when it is not shown. */
export function focusAgentRequestCard(requestId: string): boolean {
  const card = [...document.querySelectorAll<HTMLElement>('[data-request-id]')].find(
    node => node.getAttribute('data-request-id') === requestId
  );
  if (!card) return false;
  card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const field =
    card.querySelector<HTMLElement>('textarea') ?? card.querySelector<HTMLElement>('input');
  field?.focus({ preventScroll: true });
  return true;
}

/**
 * Unresolved questions of the owner's orchestrations (ADR 0178 amendment),
 * oldest first and outside the newest-200 thread window. Read-only: an
 * answerable escalation links to its human request card, the only place to
 * answer it. Settled questions drop out on the next poll and stay in history.
 */
function NeedsAttention({ query }: { query: ReturnType<typeof useMissionAttention> }) {
  if (query.isPending) return null;
  if (query.isError) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
        <span>Could not load questions that need attention: {query.error.message}</span>
        <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => void query.refetch()}>
          <RefreshCw className="size-3" aria-hidden /> Retry
        </Button>
      </div>
    );
  }
  const pages = query.data.pages;
  const total = pages[0]?.totalCount ?? 0;
  const items = pages.flatMap(page => page.items);
  if (total === 0 || items.length === 0) return null;
  return (
    <section
      className="grid min-w-0 gap-2 rounded-md border border-amber-300 bg-amber-50/60 p-3 dark:border-amber-800 dark:bg-amber-950/20"
      aria-label="Needs attention"
      data-needs-attention=""
    >
      <h3 className="text-xs font-semibold text-(--color-ink)">
        Needs attention <span className="font-normal text-(--color-ink-dim)">({total})</span>
      </h3>
      <ol className="grid min-w-0 gap-3">
        {items.map(item => (
          <AttentionItem key={item.message.messageId} item={item} />
        ))}
      </ol>
      {query.hasNextPage ? (
        <div>
          <Button
            variant="ghost"
            className="h-7 px-2 text-xs"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage
              ? 'Loading…'
              : `Show more (${Math.max(total - items.length, 0)} more)`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function AttentionItem({ item }: { item: CoordinationAttentionItemDto }) {
  const [missing, setMissing] = useState(false);
  const title =
    item.objectiveTitle && item.objectiveTitle.trim() !== ''
      ? item.objectiveTitle
      : 'Untitled objective';
  return (
    <li
      className="grid min-w-0 gap-1"
      data-attention={item.attention}
      data-message-id={item.message.messageId}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
          {ATTENTION_LABEL[item.attention]}
          {item.reference ? ` · ${item.reference}` : ''}
        </span>
        <span className="font-medium text-(--color-ink)">{title}</span>
        {item.objectiveDisplayKey ? (
          <span className="font-mono text-(--color-ink-dim)">{item.objectiveDisplayKey}</span>
        ) : null}
      </div>
      <ol className="grid min-w-0">
        <Message message={item.message} />
      </ol>
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-(--color-ink-dim)">
        {item.answerable && item.agentRequestId ? (
          <>
            <Button
              variant="secondary"
              className="h-7 px-2 text-xs"
              onClick={() => setMissing(!focusAgentRequestCard(item.agentRequestId!))}
            >
              Answer {item.reference ?? 'question'}
            </Button>
            {missing ? (
              <span>Show all blocking questions at the top of the mission to answer it.</span>
            ) : (
              <span>Answers go through the human request, not the agent thread.</span>
            )}
          </>
        ) : item.attention === 'escalation' ? (
          <span>
            {item.agentRequestStatus
              ? `Its human request is ${item.agentRequestStatus.replaceAll('_', ' ')}; it can no longer be answered here.`
              : 'No human request was created for it.'}
          </span>
        ) : item.attention === 'idle_notice' ? (
          <span>
            {item.ownerNotifiedAt
              ? `You were notified ${formatDateTime(item.ownerNotifiedAt)} that the worker is waiting. `
              : ''}
            There is no human request: the coordinator must answer it or the worker can escalate it.
          </span>
        ) : (
          <span>Waiting for an agent to reply. Nothing for you to answer yet.</span>
        )}
      </div>
    </li>
  );
}
