export const CLAUDE_WAKE = 'wakeClaudeCloud' as const;
export const CLAUDE_WAKE_TOPIC = 'overlord.coordination.claude-wake.v1';
export const CLAUDE_WAKE_WINDOW_MS = 60_000;

export function claudeWakeDisabled(): boolean {
  return ['1', 'true'].includes(
    process.env.OVERLORD_CLAUDE_WAKE_DISABLED?.trim().toLowerCase() ?? ''
  );
}

export function isClaudeCloudConversation(value: unknown): value is string {
  return typeof value === 'string' && /^session_[A-Za-z0-9]{16,80}$/.test(value);
}

export function inboxAlert(delivered: unknown, wakeId?: string) {
  const prefix = wakeId ? `Overlord inbox alert (${wakeId}).` : 'Overlord inbox alert.';
  return delivered === true
    ? `${prefix} A worker delivered. Check your Overlord inbox and decide whether to act or wait.`
    : `${prefix} Check your Overlord inbox.`;
}
