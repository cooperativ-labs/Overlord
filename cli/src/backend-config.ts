import { CliError } from './errors.js';
import { promptLine as promptLineShared } from './prompt.js';

export type BackendMode = 'local' | 'cloud';

export type BackendConfigResult = {
  configPath: string;
  mode: BackendMode;
  url: string;
};

/**
 * What differs between the callers of `configureBackend`: the wording around the
 * prompts. Validation, defaults and the config write are shared.
 */
export type BackendPresentation = {
  /** Shown before the first prompt (e.g. a step title or an introduction). */
  intro?: () => void;
  /** Error shown when stdin is not a TTY. */
  nonInteractiveMessage: string;
  /** Runs after the user picks `local`, before the local URL prompt. */
  beforeLocalUrl?: () => Promise<void>;
  /** Runs after the config is written (interactive and argument flows). */
  onConfigured?: (result: BackendConfigResult) => void;
};

export type ConfigureBackendOptions =
  | {
      interactive: true;
      presentation: BackendPresentation;
      /** Test seam; defaults to the shared readline prompt. */
      prompt?: (options: { message: string; defaultValue?: string }) => Promise<string>;
      /** Test seam; defaults to the resolved config write path. */
      targetPath?: string;
    }
  | {
      interactive: false;
      args: { target: string; url?: string };
      presentation?: Pick<BackendPresentation, 'onConfigured'>;
      targetPath?: string;
    };

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function requireHttpUrl(mode: BackendMode, url: string): void {
  if (!isHttpUrl(url)) {
    throw new CliError({
      message: `${mode === 'cloud' ? 'Cloud' : 'Local'} backend must be an http:// or https:// URL.`
    });
  }
}

/**
 * The single flow that picks a backend (local or cloud), validates its URL and
 * writes it to the CLI config. `ovld setup`, `ovld config set` and `ovld login`
 * all go through here.
 */
export async function configureBackend(
  options: ConfigureBackendOptions
): Promise<BackendConfigResult> {
  const {
    assertConfigWritable,
    DEFAULT_LOCAL_BACKEND_URL,
    loadConfig,
    resolveConfigWritePath,
    writeConfig
  } = await import('./config.js');

  const targetPath = options.targetPath ?? resolveConfigWritePath();
  assertConfigWritable(targetPath);
  const current = loadConfig(targetPath);

  let mode: BackendMode;
  let url: string;

  if (options.interactive) {
    const { presentation } = options;
    const prompt =
      options.prompt ??
      ((promptOptions: { message: string; defaultValue?: string }) =>
        promptLineShared({
          ...promptOptions,
          nonInteractiveMessage: presentation.nonInteractiveMessage
        }));

    presentation.intro?.();
    const type = (
      await prompt({ message: 'Backend type (local/cloud)', defaultValue: current.backendMode })
    ).toLowerCase();

    if (type === 'cloud') {
      mode = 'cloud';
      url = await prompt({
        message: 'Cloud backend URL',
        defaultValue:
          current.backendMode === 'cloud' ? (current.backendUrl ?? undefined) : undefined
      });
      if (!url) throw new CliError({ message: 'Cloud backend URL is required.' });
    } else if (type === 'local') {
      mode = 'local';
      await presentation.beforeLocalUrl?.();
      url = await prompt({
        message: 'Local backend URL',
        defaultValue: current.backendUrl ?? DEFAULT_LOCAL_BACKEND_URL
      });
    } else {
      throw new CliError({ message: 'Backend type must be `local` or `cloud`.' });
    }
  } else {
    const { target, url: argUrl } = options.args;
    if (target === 'local') {
      mode = 'local';
      url = argUrl?.trim() || DEFAULT_LOCAL_BACKEND_URL;
    } else if (target === 'cloud') {
      mode = 'cloud';
      url = argUrl?.trim() ?? '';
      if (!url) throw new CliError({ message: 'Cloud backend URL is required.' });
    } else {
      throw new CliError({ message: 'Usage: ovld config set [local [url]|cloud <url>]' });
    }
  }

  requireHttpUrl(mode, url);
  writeConfig({ targetPath, config: { backendMode: mode, backendUrl: url } });
  const result: BackendConfigResult = { configPath: targetPath, mode, url };
  options.presentation?.onConfigured?.(result);
  return result;
}
