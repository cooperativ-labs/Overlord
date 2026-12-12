import { ObjectiveKeyLink } from './MissionSummaryParts.tsx';

/** The objective that published the summary (ADR 0076). */
export function MissionSummaryProvenanceLine({ objectiveKey }: { objectiveKey: string | null }) {
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-(--color-ink-dim)">
      <span>Updated by</span>
      {objectiveKey ? (
        <ObjectiveKeyLink
          objectiveKey={objectiveKey}
          ariaLabel={`Open objective ${objectiveKey}, which wrote this summary`}
        />
      ) : (
        <span>an agent</span>
      )}
    </p>
  );
}
