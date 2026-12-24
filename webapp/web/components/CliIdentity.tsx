export function cliSourceLabel(source: DesktopCliInfo['source']): string {
  return source === 'installed' ? 'Installed' : 'Bundled with the app';
}

/** Which `ovld` something runs: source, version and path. */
export function CliIdentity({
  label,
  path,
  version
}: {
  label?: string;
  path: string;
  version: string | null;
}) {
  return (
    <>
      <span>
        {[label, version ? `v${version}` : 'unknown version'].filter(Boolean).join(' · ')}
      </span>
      <span className="block break-all font-mono text-muted-foreground">{path}</span>
    </>
  );
}
