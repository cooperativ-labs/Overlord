import { Building2, Check, FolderGit2, Link2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import { useSendMessage, useToolResult } from '../../src/bridge/host-bridge.tsx';
import { EmptyState, LoadingSkeleton, WidgetErrorView } from '../../src/components/states.tsx';

import {
  chooseCandidateMessage,
  type ProjectCandidate,
  type ProjectSelectorView,
  projectSelectorView
} from './model.ts';

/**
 * The `overlord_resolve_project` view: one project card the person can check at a glance
 * (name, the checkout it resolved through, its id), or, when a name matched in several
 * workspaces, the candidates to pick from. Picking sends a chat message naming the
 * workspace, so the model retries with it.
 */
export function ProjectSelector() {
  const result = useToolResult();

  if (result.status === 'waiting') return <LoadingSkeleton label="Resolving project" rows={1} />;
  if (result.status === 'cancelled') {
    return (
      <EmptyState
        title="Cancelled"
        description="The request was cancelled before Overlord answered."
      />
    );
  }
  if (result.status === 'bridge_failed' || result.status === 'error') {
    return <WidgetErrorView error={result.error} title="Couldn't resolve the project" />;
  }

  const view = projectSelectorView(result.structuredContent);
  if (view.kind === 'resolved') return <ResolvedProject view={view} />;
  if (view.kind === 'selection') return <ChooseProject view={view} />;
  return <EmptyState title="No project" description="Overlord did not return a project." />;
}

function ResolvedProject({ view }: { view: Extract<ProjectSelectorView, { kind: 'resolved' }> }) {
  return (
    <section aria-label={`Project ${view.projectName}`} className="flex flex-col">
      <div className="flex items-start gap-3 px-3 py-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <FolderGit2 aria-hidden="true" className="size-4.5" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="m-0 min-w-0 truncate text-[15px] font-semibold">{view.projectName}</h1>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
              <Check aria-hidden="true" className="size-3" />
              Resolved
            </span>
          </div>
          <span className="truncate font-mono text-[11px] text-muted-foreground select-all">
            {view.projectId}
          </span>
        </div>
      </div>
      <dl className="m-0 flex flex-col divide-y divide-border border-t border-border">
        <Row label="Checkout">
          {view.resourcePath ? (
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate font-mono text-xs" title={view.resourcePath}>
                {view.resourcePath}
              </span>
              {view.resourceKey ? <Badge>{view.resourceKey}</Badge> : null}
              {view.isPrimary ? <Badge>primary</Badge> : null}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">No repository linked</span>
          )}
        </Row>
        {view.otherLinked.length > 0 ? (
          <Row label="Also linked">
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {view.otherLinked.map(project => (
                <li key={project.projectId} className="flex min-w-0 items-center gap-2">
                  <Link2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{project.projectName}</span>
                  {project.resourceKey ? <Badge>{project.resourceKey}</Badge> : null}
                </li>
              ))}
            </ul>
          </Row>
        ) : null}
      </dl>
    </section>
  );
}

function ChooseProject({ view }: { view: Extract<ProjectSelectorView, { kind: 'selection' }> }) {
  const message = useSendMessage();
  const [chosen, setChosen] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const choose = (candidate: ProjectCandidate) => {
    setChosen(candidate.id);
    setFailed(null);
    void message.send(chooseCandidateMessage(candidate)).then(outcome => {
      if (!outcome.ok) {
        setChosen(null);
        setFailed(outcome.error.message);
      }
    });
  };

  return (
    <section aria-label="Choose a project" className="flex flex-col">
      <header className="flex flex-col gap-0.5 border-b border-border px-3 py-2.5">
        <h1 className="m-0 text-sm font-semibold">
          {view.projectRef ? `Which "${view.projectRef}"?` : 'Which project?'}
        </h1>
        <p className="m-0 text-xs text-muted-foreground">
          {view.candidates.length} projects match in different workspaces.
          {message.supported ? ' Pick one to continue.' : ' Tell Claude which one to use.'}
        </p>
      </header>
      {view.candidates.length === 0 ? (
        <EmptyState title="No candidates" description={view.message} />
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
          {view.candidates.map(candidate => (
            <li key={candidate.id} className="flex items-center gap-3 px-3 py-2">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                <FolderGit2 aria-hidden="true" className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">{candidate.name}</span>
                <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  <Building2 aria-hidden="true" className="size-3 shrink-0" />
                  <span className="truncate">{candidate.workspaceName}</span>
                </span>
              </span>
              {message.supported ? (
                <button
                  type="button"
                  className="ov-button"
                  disabled={chosen !== null}
                  onClick={() => choose(candidate)}
                  aria-label={`Use ${candidate.name} in ${candidate.workspaceName}`}
                >
                  {chosen === candidate.id ? (
                    <>
                      <Check aria-hidden="true" className="size-3.5" />
                      Chosen
                    </>
                  ) : (
                    'Use this'
                  )}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {failed ? (
        <p
          role="alert"
          className="m-0 border-t border-border px-3 py-2 text-xs text-red-700 dark:text-red-300"
        >
          Couldn't send your choice: {failed}
        </p>
      ) : null}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 px-3 py-2">
      <dt className="w-24 shrink-0 pt-px text-xs text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 flex-1">{children}</dd>
    </div>
  );
}

function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-md border border-border px-1.5 py-px text-[11px] text-muted-foreground">
      {children}
    </span>
  );
}
