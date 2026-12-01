import { ArrowRight, Check, CircleCheck, CircleX, Copy, TerminalSquare } from 'lucide-react';

import { Button, buttonVariants } from '@/components/ui/button';
import { CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useCopyToClipboard } from '@/lib/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

export type OAuthDecision = 'approve' | 'deny';

/** Authorization codes are single-use and expire five minutes after approval (backend/oauth.ts). */
const CODE_TTL_MINUTES = 5;

export function OAuthCompletionPanel({
  clientName,
  decision,
  redirectTo
}: {
  clientName: string;
  decision: OAuthDecision;
  redirectTo: string;
}) {
  const { copied, copy } = useCopyToClipboard();
  const approved = decision === 'approve';
  const redirectHost = safeHost(redirectTo);

  async function handleCopy() {
    try {
      await copy(redirectTo);
    } catch {
      /* clipboard may be unavailable; the URL stays visible and selectable */
    }
  }

  return (
    <>
      <CardHeader className="space-y-2 pb-4">
        <div className="flex items-center gap-2">
          {approved ? (
            <CircleCheck className="size-5 text-primary" aria-hidden />
          ) : (
            <CircleX className="size-5 text-muted-foreground" aria-hidden />
          )}
          <CardTitle className="text-lg">
            {approved ? `Finish connecting ${clientName}` : 'Connection denied'}
          </CardTitle>
        </div>
        <CardDescription>
          {approved
            ? `Approved. Hand the result back to ${clientName} to complete the connection.`
            : `Let ${clientName} know so it can stop waiting for approval.`}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-5">
        <section className="space-y-2">
          <h2 className="text-sm font-medium">{clientName} is on this computer</h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Continue to return to {clientName}
            {redirectHost ? ` at ${redirectHost}` : ''}.
          </p>
          <a href={redirectTo} className={cn(buttonVariants({ size: 'lg' }), 'w-full sm:w-auto')}>
            Return to {clientName}
            <ArrowRight className="size-4" />
          </a>
        </section>

        <section className="space-y-2 border-t pt-4">
          <h2 className="flex items-center gap-1.5 text-sm font-medium">
            <TerminalSquare className="size-4 text-muted-foreground" aria-hidden />
            {clientName} is on another machine or in no-browser mode
          </h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Returning will show &ldquo;This site can&rsquo;t be reached&rdquo;, because{' '}
            {redirectHost || 'the callback address'} only exists where {clientName} runs. Copy the
            callback URL instead and paste it where {clientName} asks for it.
          </p>
          <div className="space-y-2 rounded-lg border bg-muted/40 p-2">
            <code
              aria-label="Callback URL"
              className="block max-h-28 overflow-y-auto break-all rounded bg-background px-2 py-1.5 font-mono text-xs select-all"
            >
              {redirectTo}
            </code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => void handleCopy()}
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? 'Copied callback URL' : 'Copy callback URL'}
            </Button>
          </div>
          {approved ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              The URL contains a one-time code that expires in {CODE_TTL_MINUTES} minutes. Keep it
              private; if it expires, start the connection again from {clientName}.
            </p>
          ) : null}
        </section>
      </CardContent>
    </>
  );
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}
