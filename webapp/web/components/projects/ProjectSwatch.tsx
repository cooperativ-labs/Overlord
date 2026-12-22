type ProjectSwatchProps = {
  /** Fill and border colour; ignored for the empty (Inbox) swatch. */
  color?: string | null;
  /** Outlined, unfilled swatch used for "No project (Inbox)". */
  empty?: boolean;
  /** Keep the swatch from shrinking inside a flex row (default true). */
  shrink?: boolean;
};

/** Small square project colour swatch shown in project pickers. */
export function ProjectSwatch({ color, empty = false, shrink = true }: ProjectSwatchProps) {
  const className = [
    'h-3 w-3',
    shrink ? 'shrink-0' : null,
    'rounded-[4px] border',
    empty ? 'border-muted-foreground' : null
  ]
    .filter(Boolean)
    .join(' ');
  if (empty) return <span className={className} />;
  return (
    <span
      className={className}
      style={{
        backgroundColor: color ?? undefined,
        borderColor: color ?? undefined
      }}
    />
  );
}
