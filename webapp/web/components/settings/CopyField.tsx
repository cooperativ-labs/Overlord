import { CopyableCode } from '@/components/ui/copyable-code';

/** A labelled, read-only value with a copy button. */
export function CopyField({ label, value }: { label: string; value: string }) {
  return <CopyableCode label={label} value={value} surface="background" />;
}
