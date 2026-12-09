import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyWidgetEnvironment, type ThemeTarget, widgetEnvironment } from './theme.ts';

function target() {
  const classes = new Set<string>();
  const style = new Map<string, string>();
  const dataset: Record<string, string | undefined> = {};
  const element: ThemeTarget = {
    classList: {
      toggle(token, force) {
        const on = force ?? !classes.has(token);
        if (on) classes.add(token);
        else classes.delete(token);
        return on;
      }
    },
    style: {
      setProperty: (name, value) => void style.set(name, value),
      removeProperty: name => {
        const previous = style.get(name) ?? '';
        style.delete(name);
        return previous;
      }
    },
    dataset
  };
  return { element, classes, style, dataset };
}

test('the host theme switches the web app .dark class and follows a change', () => {
  const root = target();
  applyWidgetEnvironment(root.element, widgetEnvironment({ theme: 'dark' }, false));
  assert.ok(root.classes.has('dark'));
  assert.equal(root.style.get('color-scheme'), 'dark');
  applyWidgetEnvironment(root.element, widgetEnvironment({ theme: 'light' }, true));
  assert.equal(root.classes.has('dark'), false);
  assert.equal(root.style.get('color-scheme'), 'light');
});

test('without a host theme the system preference decides', () => {
  assert.equal(widgetEnvironment(undefined, true).theme, 'dark');
  assert.equal(widgetEnvironment({}, false).theme, 'light');
});

test('host fonts are used when sent and removed when not', () => {
  const root = target();
  applyWidgetEnvironment(
    root.element,
    widgetEnvironment(
      {
        styles: {
          variables: { '--font-sans': 'Host Sans, sans-serif', '--font-mono': ' ' } as never
        }
      },
      false
    )
  );
  assert.equal(root.style.get('--host-font-sans'), 'Host Sans, sans-serif');
  assert.equal(root.style.has('--host-font-mono'), false, 'a blank value keeps the system stack');
  applyWidgetEnvironment(root.element, widgetEnvironment({}, false));
  assert.equal(root.style.has('--host-font-sans'), false);
});

test('safe areas, platform and display mode reach the root', () => {
  const root = target();
  applyWidgetEnvironment(
    root.element,
    widgetEnvironment(
      {
        platform: 'mobile',
        displayMode: 'fullscreen',
        safeAreaInsets: { top: 47, right: 0, bottom: 34, left: -3 }
      },
      false
    )
  );
  assert.equal(root.style.get('--safe-top'), '47px');
  assert.equal(root.style.get('--safe-bottom'), '34px');
  assert.equal(root.style.get('--safe-left'), '0px', 'negative insets are ignored');
  assert.equal(root.dataset.platform, 'mobile');
  assert.equal(root.dataset.displayMode, 'fullscreen');
  assert.equal(widgetEnvironment({ platform: 'tv' as never }, false).platform, 'unknown');
});
