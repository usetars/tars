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
});
