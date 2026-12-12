import { CopyableCode } from '@/components/ui/copyable-code';

type CopyCliCommandProps = {
  command: string;
  description?: string;
};

export function CopyCliCommand({ command, description }: CopyCliCommandProps) {
  return (
    <CopyableCode value={command} description={description} size="comfortable" truncate={false} />
  );
}
