import { cleanup, render } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { ProjectSwatch } from './ProjectSwatch.tsx';

afterEach(cleanup);

describe('ProjectSwatch', () => {
  it('renders a coloured swatch that does not shrink by default', () => {
    const { container } = render(<ProjectSwatch color="#ff0000" />);
    const swatch = container.firstElementChild as HTMLElement;
    assert.equal(swatch.className, 'h-3 w-3 shrink-0 rounded-[4px] border');
    assert.equal(swatch.style.backgroundColor, '#ff0000');
    assert.equal(swatch.style.borderColor, '#ff0000');
  });

  it('renders the outlined Inbox swatch without inline colours', () => {
    const { container } = render(<ProjectSwatch empty shrink={false} />);
    const swatch = container.firstElementChild as HTMLElement;
    assert.equal(swatch.className, 'h-3 w-3 rounded-[4px] border border-muted-foreground');
    assert.equal(swatch.getAttribute('style'), null);
  });

  it('omits colours when the project has none', () => {
    const { container } = render(<ProjectSwatch color={null} />);
    const swatch = container.firstElementChild as HTMLElement;
    assert.equal(swatch.style.backgroundColor, '');
  });
});
