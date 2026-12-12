import { Cloud, Loader2, Plus, Server, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { CopyableCode } from '@/components/ui/copyable-code';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { ButtonLoadingState } from '@/components/ui/loading-button';
import { LoadingButton } from '@/components/ui/loading-button';
import { DEFAULT_CLOUD_BACKEND_URL } from '@/lib/backend-defaults';
import { getDesktopBridge } from '@/lib/desktop-chrome';
import { errorMessage } from '@/lib/error-message.ts';
import { type BackendProfileRow, useBackendProfiles } from '@/lib/hooks/use-backend-profiles.ts';

function cliConfigCommand({ mode, backendUrl }: { mode: 'local' | 'remote'; backendUrl: string }) {
  const configMode = mode === 'local' ? 'local' : 'cloud';
  return `ovld config set ${configMode} ${backendUrl}`;
}

function CliConfigCopy({ mode, backendUrl }: { mode: 'local' | 'remote'; backendUrl: string }) {
  return (
    <CopyableCode
      className="space-y-1.5 pt-2"
      label={
        mode === 'local' ? 'Point the CLI at this database:' : 'Point the CLI at this backend:'
      }
      value={cliConfigCommand({ mode, backendUrl })}
    />
  );
}

function LocalOpenRouterSetting() {
  const bridge = getDesktopBridge()?.localOpenRouter;
  const [configured, setConfigured] = useState(false);
  const [key, setKey] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    void bridge
      .status()
      .then(result => setConfigured(result.configured))
      .catch(() => setMessage('Could not read key status.'));
  }, [bridge]);

  if (!bridge) return null;
  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      await bridge!.set(key);
      setKey('');
      setConfigured(true);
      setMessage('Key saved. Restart Overlord to apply it.');
    } catch {
      setMessage('Could not save the key. Check that secure storage is available.');
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    setMessage(null);
    try {
      await bridge!.clear();
      setKey('');
      setConfigured(false);
      setMessage('Key removed. Restart Overlord to apply the change.');
    } catch {
      setMessage('Could not remove the key.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4">
      <div>
        <h3 className="font-medium">Local OpenRouter key</h3>
        <p className="text-sm text-muted-foreground">
          Optional. Your local backend uses your key for AI features. Usage is billed to your
          OpenRouter account. The key is stored securely on this device.
        </p>
      </div>
      <p className="text-xs text-muted-foreground">
        {configured ? 'A key is saved.' : 'No key saved.'} Restart the app after changes.
      </p>
      <Label htmlFor="local-openrouter-key">OpenRouter API key</Label>
      <Input
        id="local-openrouter-key"
        type="password"
        autoComplete="off"
        value={key}
        onChange={event => setKey(event.target.value)}
      />
      <div className="flex gap-2">
        <Button type="button" disabled={busy || !key.trim()} onClick={() => void save()}>
          Save key
        </Button>
        {configured ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void remove()}>
            Remove key
          </Button>
        ) : null}
      </div>
      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}
    </section>
  );
}

export function BackendPage() {
  const {
    bridge,
    profiles,
    activeId,
    label,
    setLabel,
    backendUrl,
    setBackendUrl,
    error,
    setError,
    busy,
    switchingId,
    refresh,
    switchTo,
    addBackend
  } = useBackendProfiles({ afterAdd: 'refresh' });
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [backendToRemove, setBackendToRemove] = useState<BackendProfileRow | null>(null);
  const [removeState, setRemoveState] = useState<ButtonLoadingState>('default');

  if (!bridge) {
    return (
      <div className="space-y-2 text-sm text-muted-foreground">
        Backend switching is available in the Overlord desktop app.
      </div>
    );
  }

  function handleOpenRemoveDialog(profile: BackendProfileRow) {
    setBackendToRemove(profile);
    setRemoveState('default');
    setRemoveConfirmOpen(true);
  }

  async function handleRemove() {
    if (!bridge || !backendToRemove) return;
    setError(null);
    setRemoveState('loading');
    try {
      await bridge.removeBackend(backendToRemove.id);
      setRemoveState('success');
      setRemoveConfirmOpen(false);
      setBackendToRemove(null);
      await refresh();
    } catch (err) {
      setRemoveState('error');
      setError(errorMessage(err, 'Could not remove backend.'));
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">Backend</h2>
        <p className="text-sm text-muted-foreground">
          Choose whether this desktop app uses your local SQLite database or a hosted Postgres
          backend. Switching restarts the app so the profile you pick starts clean, and requires
          signing in again for that backend. The CLI backend URL in{' '}
          <code className="text-xs">~/.ovld/overlord.toml</code> updates with this switch, but CLI
          auth does not — run <code className="text-xs">ovld auth status</code> after changing
          backends.
        </p>
      </div>

      {activeId === 'local' ? <LocalOpenRouterSetting /> : null}

      <div className="space-y-3">
        {profiles.map(profile => {
          const isActive = profile.id === activeId;
          const switching = switchingId === profile.id;
          return (
            <div
              key={profile.id}
              className="flex items-start justify-between gap-3 rounded-lg border bg-card p-4"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  {profile.mode === 'local' ? (
                    <Server className="size-4 shrink-0" />
                  ) : (
                    <Cloud className="size-4 shrink-0" />
                  )}
                  <p className="font-medium">{profile.label}</p>
                  {isActive ? (
                    <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                      Active
                    </span>
                  ) : null}
                </div>
                <p className="truncate text-xs text-muted-foreground" title={profile.backendUrl}>
                  {profile.backendUrl}
                </p>
                <CliConfigCopy mode={profile.mode} backendUrl={profile.backendUrl} />
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!isActive ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={Boolean(switchingId) || busy}
                    onClick={() => void switchTo(profile.id)}
                  >
                    {switching ? <Loader2 className="animate-spin" /> : null}
                    Switch
                  </Button>
                ) : null}
                {profile.mode === 'remote' ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={Boolean(switchingId) || busy}
                    onClick={() => handleOpenRemoveDialog(profile)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      <div className="space-y-3 rounded-lg border p-4">
        <div className="flex items-center gap-2">
          <Plus className="size-4" />
          <h3 className="font-medium">Add cloud backend</h3>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="backend-label">Label</Label>
            <Input
              id="backend-label"
              value={label}
              onChange={event => setLabel(event.target.value)}
              disabled={busy || Boolean(switchingId)}
            />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="backend-url">Backend URL</Label>
            <Input
              id="backend-url"
              placeholder={DEFAULT_CLOUD_BACKEND_URL}
              value={backendUrl}
              onChange={event => setBackendUrl(event.target.value)}
              disabled={busy || Boolean(switchingId)}
            />
          </div>
        </div>
        <Button
          disabled={busy || Boolean(switchingId) || backendUrl.trim().length === 0}
          onClick={() => void addBackend()}
        >
          {busy ? <Loader2 className="animate-spin" /> : null}
          Add backend
        </Button>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      <Dialog
        open={removeConfirmOpen}
        onOpenChange={open => {
          setRemoveConfirmOpen(open);
          if (!open) {
            setBackendToRemove(null);
            setRemoveState('default');
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Remove {backendToRemove?.label ?? 'backend'}?</DialogTitle>
            <DialogDescription>
              This removes the saved cloud backend profile from this desktop app. Your data on the
              server is not affected. You can add the backend again later.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setRemoveConfirmOpen(false);
                setBackendToRemove(null);
              }}
            >
              Cancel
            </Button>
            <LoadingButton
              buttonState={removeState}
              setButtonState={setRemoveState}
              text="Remove backend"
              loadingText="Removing…"
              errorText="Retry"
              variant="destructive"
              onClick={() => void handleRemove()}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
