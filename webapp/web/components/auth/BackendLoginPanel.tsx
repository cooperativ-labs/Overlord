import { Loader2, Plus } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { DEFAULT_CLOUD_BACKEND_URL } from '@/lib/backend-defaults';
import { useBackendProfiles } from '@/lib/hooks/use-backend-profiles.ts';
import { cn } from '@/lib/utils';

import { BackendModeIcon } from './BackendModeIcon.tsx';

type BackendLoginPanelProps = {
  /**
   * When true, the panel renders as a bare section without its own card chrome,
   * so it can sit inside a larger surface (e.g. the auth card) alongside the
   * credentials form instead of floating as a separate card.
   */
  embedded?: boolean;
};

export function BackendLoginPanel({ embedded = false }: BackendLoginPanelProps) {
  const {
    bridge,
    profiles,
    activeId,
    activeUrl,
    label,
    setLabel,
    backendUrl,
    setBackendUrl,
    error,
    setError,
    switchingId,
    isBusy,
    busy,
    switchTo,
    addBackend
  } = useBackendProfiles({ afterAdd: 'switch' });
  const [showAddForm, setShowAddForm] = useState(false);

  if (!bridge) {
    return null;
  }

  const activeProfile = profiles.find(profile => profile.id === activeId);

  return (
    <div className={cn('space-y-3', embedded ? '' : 'mb-5 rounded-lg border bg-card p-4')}>
      <div className="space-y-1">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Backend</p>
        <p className="text-sm text-muted-foreground">Sign in to this Overlord instance.</p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="auth-backend-select">Instance</Label>
        <Select value={activeId} disabled={isBusy} onValueChange={value => void switchTo(value)}>
          <SelectTrigger id="auth-backend-select" className="w-full">
            <SelectValue>
              <span className="flex items-center gap-2">
                <BackendModeIcon mode={activeProfile?.mode} />
                {activeProfile?.label ?? 'Backend'}
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {profiles.map(profile => (
              <SelectItem key={profile.id} value={profile.id}>
                <span className="flex items-center gap-2">
                  <BackendModeIcon mode={profile.mode} />
                  {profile.label}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="truncate text-xs text-muted-foreground" title={activeUrl}>
          {switchingId ? 'Switching backend…' : activeUrl}
        </p>
      </div>

      {showAddForm ? (
        <div className="space-y-3 border-t pt-3">
          <div className="space-y-2">
            <Label htmlFor="auth-backend-label">Label</Label>
            <Input
              id="auth-backend-label"
              value={label}
              onChange={event => setLabel(event.target.value)}
              disabled={isBusy}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="auth-backend-url">Backend URL</Label>
            <Input
              id="auth-backend-url"
              placeholder={DEFAULT_CLOUD_BACKEND_URL}
              value={backendUrl}
              onChange={event => setBackendUrl(event.target.value)}
              disabled={isBusy}
            />
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={isBusy || backendUrl.trim().length === 0}
              onClick={() => void addBackend({ onAdded: () => setShowAddForm(false) })}
            >
              {busy ? <Loader2 className="animate-spin" /> : null}
              Add and switch
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={isBusy}
              onClick={() => {
                setShowAddForm(false);
                setBackendUrl(DEFAULT_CLOUD_BACKEND_URL);
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="w-full"
          disabled={isBusy}
          onClick={() => {
            setBackendUrl(DEFAULT_CLOUD_BACKEND_URL);
            setShowAddForm(true);
          }}
        >
          <Plus className="size-4" />
          Add backend
        </Button>
      )}

      {error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      ) : null}
    </div>
  );
}
