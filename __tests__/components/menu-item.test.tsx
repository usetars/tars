import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MenuItem } from '../../src/components/ui/Menu';

/**
 * A menu's row (3.0.0, L5; rows 15 and 22 of design/b/components.pen). How it can fail, written before the code:
 * 1. its key is part of its name: a screen reader hears "Rename R", and what looks a row up by its word misses it;
 * 2. the key is drawn and announced nowhere, or announced under the glyph a keyboard has no name for;
 * 3. the current value of a choice looks chosen and does not say so, or a plain action says it is a choice;
 * 4. a dangerous row looks like the others;
 * 5. a greyed row does not say why, or is out of the arrows' reach (natively disabled);
 * 6. it is not 32 tall.
 */

const row = (el: React.ReactElement) => {
  const html = renderToStaticMarkup(el);
  const tag = html.slice(0, html.indexOf('>') + 1);
  return { html, tag, attr: (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? null };
};

describe('MenuItem', () => {
  it('keeps its key out of its name, and announces it (1, 2)', () => {
    const { html, attr } = row(<MenuItem keyHint="R">Rename</MenuItem>);
    expect(html).toMatch(/<span aria-hidden="true"[^>]*>R<\/span>/);
    expect(attr('aria-keyshortcuts')).toBe('R');
    expect(row(<MenuItem keyHint="⌫">Delete</MenuItem>).attr('aria-keyshortcuts')).toBe('Backspace Delete');
    expect(row(<MenuItem>Settle</MenuItem>).attr('aria-keyshortcuts')).toBeNull();
  });

  it.each([[undefined, 'menuitem', null], [true, 'menuitemradio', 'true'], [false, 'menuitemradio', 'false']] as const)('checked %s is a %s (3)', (checked, role, says) => {
    const { attr } = row(<MenuItem checked={checked}>tars-demo</MenuItem>);
    expect(attr('role')).toBe(role);
    expect(attr('aria-checked')).toBe(says);
  });

  it('draws the chosen one in the tint with a check, a danger in the error colour (3, 4)', () => {
    const chosen = row(<MenuItem checked>tars-demo</MenuItem>);
    expect(chosen.attr('class')).toContain('bg-accent-dim');
    expect(chosen.html).toContain('<svg');
    expect(row(<MenuItem danger>Delete</MenuItem>).attr('class')).toContain('text-danger');
    expect(row(<MenuItem>Pin</MenuItem>).attr('class')).not.toContain('text-danger');
  });

  it('says why it is greyed and stays in reach (5)', () => {
    const { html, tag, attr } = row(<MenuItem disabledReason="The chat is running">Delete</MenuItem>);
    expect(tag).not.toMatch(/ disabled(=|>| )/);
    expect(attr('aria-disabled')).toBe('true');
    expect(html).toContain(`<span id="${attr('aria-describedby')}" hidden="">The chat is running</span>`);
  });

  it('is 32 tall (6)', () => {
    expect(row(<MenuItem>Pin</MenuItem>).attr('class')?.split(' ')).toContain('h-8');
  });
});
