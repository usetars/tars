import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { Button } from '../../src/components/ui/Button';
import { Chip } from '../../src/components/ui/Chip';
import { Dropdown } from '../../src/components/ui/Dropdown';
import { Input, PasswordInput, Select, Textarea } from '../../src/components/ui/Field';
import { MenuPicker } from '../../src/components/ui/MenuPicker';
import { SegmentedControl } from '../../src/components/ui/SegmentedControl';
import { Toggle } from '../../src/components/Settings/Toggle';

/**
 * A greyed control says why (3.0.0, L2; the owner's rule of 6 December: the reason in a tooltip on hover and on keyboard
 * focus, never under the control). What each piece hands the page. How it can fail, written before the code:
 * 1. the control is disabled natively: out of the Tab order and deaf to the pointer, so nobody can reach its reason;
 * 2. nothing says it is disabled, or it does not look it;
 * 3. the reason is not tied to the control (aria-describedby naming no element, or one without the reason);
 * 4. the native title is there as well: two bubbles;
 * 5. a control with no reason changes: a plain `disabled` must stay the browser's own;
 * 6. a field with a reason can still be typed in.
 * What the tooltip does in time is disabled-reason-timing.test.tsx; a real window, e2e/disabled-reason.spec.ts.
 */

const WHY = 'Add a project first.';
const none = () => {};
const A = [{ value: 'a', label: 'A' }];

const PIECES: Array<[string, string, (reason?: string) => ReactElement]> = [
  ['Button', 'button', why => <Button disabledReason={why} title="Start it">Start</Button>],
  ['Chip', 'button', why => <Chip disabledReason={why} title="Start it">Gemini</Chip>],
  ['SegmentedControl', 'button', why => <SegmentedControl value="b" onChange={none} options={[{ value: 'a', label: 'A', title: 'Start it', disabledReason: why }]} />],
  ['Toggle', 'button', why => <Toggle label="Share" enabled={false} onChange={none} disabledReason={why} />],
  ['Input', 'input', why => <Input disabledReason={why} title="Start it" />],
  ['PasswordInput', 'input', why => <PasswordInput disabledReason={why} title="Start it" />],
  ['Select', 'select', why => <Select disabledReason={why} title="Start it" />],
  ['Textarea', 'textarea', why => <Textarea disabledReason={why} title="Start it" />],
  ['Dropdown', 'button', why => <Dropdown value="a" onChange={none} options={A} disabledReason={why} title="Start it" />],
  ['MenuPicker', 'button', why => <MenuPicker value="a" onChange={none} options={A} ariaLabel="Model" disabledReason={why} title="Start it" />],
];

const opening = (html: string, tag: string) => html.match(new RegExp(`<${tag}\\b[^>]*>`))![0];
const attribute = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

describe.each(PIECES)('%s, greyed with a reason', (_name, tag, piece) => {
  const html = renderToStaticMarkup(piece(WHY));
  const control = opening(html, tag);

  it('stays reachable, and says and shows that it is disabled (1, 2)', () => {
    expect(attribute(control, 'disabled')).toBeUndefined();
    expect(control).not.toContain('tabindex="-1"');
    expect(attribute(control, 'aria-disabled')).toBe('true');
    expect(attribute(control, 'class')!.split(/\s+/)).toEqual(expect.arrayContaining(['aria-disabled:opacity-40', 'aria-disabled:cursor-not-allowed']));
  });

  it('is described by its reason, and by no native title (3, 4)', () => {
    const id = attribute(control, 'aria-describedby');
    expect(id).toBeTruthy();
    expect(html).toContain(`<span id="${id}" hidden="">${WHY}</span>`);
    expect(attribute(control, 'title')).toBeUndefined();
  });

  it('changes nothing without a reason (5)', () => {
    const plain = renderToStaticMarkup(piece());
    expect(attribute(opening(plain, tag), 'aria-disabled')).toBeUndefined();
    expect(attribute(opening(plain, tag), 'aria-describedby')).toBeUndefined();
    expect(plain).not.toContain('hidden=""');
  });
});

it('a plain disabled stays the browser\'s own (5)', () => {
  expect(attribute(opening(renderToStaticMarkup(<Button disabled>Save</Button>), 'button'), 'disabled')).toBe('');
});

it.each([['Input', <Input key="i" disabledReason={WHY} />, 'input'], ['PasswordInput', <PasswordInput key="p" disabledReason={WHY} />, 'input'], ['Textarea', <Textarea key="t" disabledReason={WHY} />, 'textarea']])(
  '%s takes no typing while it has a reason, and does not wear the read-only look (6)', (_name, element, tag) => {
    const control = opening(renderToStaticMarkup(element), tag);
    expect(attribute(control, 'readOnly') ?? attribute(control, 'readonly')).toBe('');
    expect(attribute(control, 'class')).not.toContain('read-only:enabled:bg-card');
  });
