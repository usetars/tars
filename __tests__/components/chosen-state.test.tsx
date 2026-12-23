import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { Button } from '../../src/components/ui/Button';
import { Chip } from '../../src/components/ui/Chip';
import { Dropdown } from '../../src/components/ui/Dropdown';
import { Input, PasswordInput, Select, Textarea } from '../../src/components/ui/Field';
import { SegmentedControl } from '../../src/components/ui/SegmentedControl';

/**
 * The owner's 29-A: a chosen tab, filter, chip or segment is the accent's tint with its ink, whichever piece draws it
 * (rows 5, 7 and 8 of design/b/components.pen); and a field's line is the field token. Written before the change, as
 * the ways it can fail:
 * 1. a piece still draws its chosen state on the raised surface, which is what a hover looks like: two meanings for one
 *    fill, and the Dashboard's tabs not reading as the Agents page's filters do;
 * 2. the ink is missing: the page's own text on the tint, or the accent itself, 3:1 on it in light;
 * 3. what is not chosen takes the tint;
 * 4. a field or a dropdown keeps the strong line, 1.7:1 on the page.
 * L3, a field is underlined (rows 11 to 13), written before that change:
 * 5. it keeps a box, or a fill of its own at rest: only the textarea stays a box (row 12);
 * 6. its line does not go to 2px on focus (a dropdown's, while its list is open), or the text moves when it does: the
 *    second pixel must come out of the room kept for it.
 */

const classesOf = (element: ReactElement, tag: string) =>
  [...renderToStaticMarkup(element).matchAll(new RegExp(`<${tag}\\b[^>]*?class="([^"]*)"`, 'g'))].map(m => m[1].split(/\s+/));

const PIECES: Array<[string, (chosen: boolean) => string[]]> = [
  ['Button', chosen => classesOf(<Button active={chosen}>Chats</Button>, 'button')[0]],
  ['Chip', chosen => classesOf(<Chip active={chosen}>Codex</Chip>, 'button')[0]],
  ['SegmentedControl', chosen => classesOf(
    <SegmentedControl value={chosen ? 'dark' : 'light'} onChange={() => {}} options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]} />, 'button')[0]],
];

describe('the chosen state', () => {
  it.each(PIECES)('%s: the tint and its ink, and only when chosen (1, 2, 3)', (_name, draw) => {
    expect(draw(true)).toEqual(expect.arrayContaining(['bg-accent-dim', 'text-accent-ink']));
    expect(draw(true).filter(c => ['bg-secondary', 'text-foreground', 'text-primary'].includes(c))).toEqual([]);
    expect(draw(false).filter(c => ['bg-accent-dim', 'text-accent-ink'].includes(c))).toEqual([]);
  });
});

describe('the line of a field', () => {
  it.each<[string, ReactElement, string]>([
    ['Input', <Input key="i" />, 'input'],
    ['PasswordInput', <PasswordInput key="p" />, 'input'],
    ['Select', <Select key="s" />, 'select'],
    ['Textarea', <Textarea key="t" />, 'textarea'],
    ['Dropdown', <Dropdown key="d" value="a" onChange={() => {}} options={[{ value: 'a', label: 'A' }]} />, 'button'],
  ])('%s: the field token (4)', (_name, element, tag) => {
    const [classes] = classesOf(element, tag);
    expect(classes).toContain('border-field');
    expect(classes).not.toContain('border-border-accent');
  });

  it.each<[string, ReactElement, string, string]>([
    ['Input', <Input key="i" />, 'input', 'focus'],
    ['PasswordInput', <PasswordInput key="p" />, 'input', 'focus'],
    ['Select', <Select key="s" />, 'select', 'focus'],
    ['Dropdown', <Dropdown key="d" value="a" onChange={() => {}} options={[{ value: 'a', label: 'A' }]} />, 'button', 'focus-visible'],
  ])('%s: a line under it, no box and no fill, 2px on focus with the text in place (5, 6)', (_name, element, tag, focus) => {
    const [classes] = classesOf(element, tag);
    expect(classes).toEqual(expect.arrayContaining(['bg-transparent', 'border-0', 'border-b', 'pb-px', `${focus}:border-b-2`, `${focus}:pb-0`]));
    expect(classes.filter(c => ['border', 'bg-background'].includes(c))).toEqual([]);
  });

  it('the textarea stays a box (5)', () => {
    const [classes] = classesOf(<Textarea />, 'textarea');
    expect(classes).toEqual(expect.arrayContaining(['border', 'border-field']));
    expect(classes).not.toContain('border-0');
  });
});
