import type { McpUiHostContext, McpUiTheme } from '@modelcontextprotocol/ext-apps';

/**
 * How the host's context shows up inside a widget. Overlord's own tokens
 * (`@overlord/presentation/tokens.css`) draw every surface; the host supplies only
 * light or dark, its fonts, the safe areas and the platform.
 */
export type WidgetEnvironment = {
  theme: McpUiTheme;
  /** Host `--font-sans`, or null to keep the system stack. */
  fontSans: string | null;
  /** Host `--font-mono`, or null to keep the system stack. */
  fontMono: string | null;
  safeAreaInsets: { top: number; right: number; bottom: number; left: number };
  platform: 'web' | 'desktop' | 'mobile' | 'unknown';
  displayMode: 'inline' | 'fullscreen' | 'pip';
};

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function prefersDark(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

function hostVariable(context: McpUiHostContext | undefined, name: '--font-sans' | '--font-mono') {
  const value = context?.styles?.variables?.[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function insets(context: McpUiHostContext | undefined) {
  const value = context?.safeAreaInsets;
  if (!value) return ZERO_INSETS;
  const clean = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);
  return {
    top: clean(value.top),
    right: clean(value.right),
    bottom: clean(value.bottom),
    left: clean(value.left)
  };
}

/**
 * Reads the parts of the host context a widget uses. A host that sends no theme gets
 * the reader's system preference, so the widget never shows light text on a light chat.
 */
export function widgetEnvironment(
  context: McpUiHostContext | undefined,
  systemPrefersDark: boolean = prefersDark()
): WidgetEnvironment {
  const theme: McpUiTheme =
    context?.theme === 'dark' || context?.theme === 'light'
      ? context.theme
      : systemPrefersDark
        ? 'dark'
        : 'light';
  const platform = context?.platform;
  const displayMode = context?.displayMode;
  return {
    theme,
    fontSans: hostVariable(context, '--font-sans'),
    fontMono: hostVariable(context, '--font-mono'),
    safeAreaInsets: insets(context),
    platform:
      platform === 'web' || platform === 'desktop' || platform === 'mobile' ? platform : 'unknown',
    displayMode: displayMode === 'fullscreen' || displayMode === 'pip' ? displayMode : 'inline'
  };
}

/** The element a widget themes: usually `document.documentElement`. */
export type ThemeTarget = {
  classList: { toggle(token: string, force?: boolean): boolean };
  style: { setProperty(name: string, value: string): void; removeProperty(name: string): string };
  dataset: Record<string, string | undefined>;
};

/**
 * Applies the environment to the root element: the same `.dark` class the web app
 * uses, `color-scheme`, the host font stacks (consumed by `widget.css`), the safe-area
 * insets as padding variables, and the platform and display mode as data attributes.
 */
export function applyWidgetEnvironment(target: ThemeTarget, env: WidgetEnvironment): void {
  target.classList.toggle('dark', env.theme === 'dark');
  target.style.setProperty('color-scheme', env.theme);
  if (env.fontSans) target.style.setProperty('--host-font-sans', env.fontSans);
  else target.style.removeProperty('--host-font-sans');
  if (env.fontMono) target.style.setProperty('--host-font-mono', env.fontMono);
  else target.style.removeProperty('--host-font-mono');
  target.style.setProperty('--safe-top', `${env.safeAreaInsets.top}px`);
  target.style.setProperty('--safe-right', `${env.safeAreaInsets.right}px`);
  target.style.setProperty('--safe-bottom', `${env.safeAreaInsets.bottom}px`);
  target.style.setProperty('--safe-left', `${env.safeAreaInsets.left}px`);
  target.dataset.platform = env.platform;
  target.dataset.displayMode = env.displayMode;
}
