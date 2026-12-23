import type { ReactNode } from 'react';
import {
  Button, Chip, Dropdown, ErrorState, FieldError, Input, Label, MenuItem, MenuPicker, Pager, PasswordInput, SegmentedControl, Select, SortHeader, StatusBadge, Textarea, Toggle,
} from '@/components/ui';
import { menuBoxClass } from '@/components/ui/Menu';

/**
 * The gallery's one list: each row is a row of design/b/components.pen (`C · The pieces` and `C · More pieces, every
 * state`), under the same number and the same name, with the states that hold still. Hover, focus and pressed are the
 * reader's own pointer and keyboard. A piece that lands adds its row here and leaves NOT_BUILT; the two together are
 * every row of the drawing (__tests__/components/gallery.test.tsx).
 */
export interface GalleryRow {
  row: number;
  name: string;
  file: string;
  cells: Array<{ state: string; piece: ReactNode }>;
}

const none = () => {};
/** A menu held open, for its rows alone: a real one opens from its button and goes at the first press elsewhere. */
const openMenu = (label: string, rows: ReactNode) => <div role="menu" aria-label={label} className={`w-[200px] ${menuBoxClass}`}>{rows}</div>;
const PROJECTS = [{ value: 'atlas-api', label: 'atlas-api' }, { value: 'docs-site', label: 'docs-site' }, { value: 'mobile-client', label: 'mobile-client' }];
const MODELS = [{ value: 'opus', label: 'Opus 5.5', detail: '1M' }, { value: 'sonnet', label: 'Sonnet 5', detail: '200k' }];
const THEMES = [{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }, { value: 'system', label: 'System' }];

const button = (row: number, name: string, variant: 'primary' | 'secondary' | 'ghost' | 'danger', word: string, busy: string, why: string): GalleryRow => ({
  row, name, file: 'ui/Button.tsx',
  cells: [
    { state: 'rest', piece: <Button variant={variant}>{word}</Button> },
    { state: 'disabled', piece: <Button variant={variant} disabledReason={why}>{word}</Button> },
    { state: 'loading', piece: <Button variant={variant} busy busyLabel={busy}>{word}</Button> },
  ],
});

export const ROWS: GalleryRow[] = [
  button(1, 'Primary button', 'primary', 'Start', 'Starting', 'Add a project first.'),
  button(2, 'Secondary button', 'secondary', 'Open', 'Opening', 'No project is open.'),
  button(3, 'Ghost button', 'ghost', 'Stop', 'Stopping', 'No agent is running.'),
  button(4, 'Danger button', 'danger', 'Delete', 'Deleting', 'An agent works in it.'),
  {
    row: 5, name: 'Chosen button (tab, filter)', file: 'ui/Button.tsx',
    cells: [
      { state: 'rest', piece: <Button variant="ghost">Hermes</Button> },
      { state: 'selected', piece: <Button active>Hermes</Button> },
      { state: 'disabled', piece: <Button variant="ghost" disabledReason="Connect Hermes first.">Hermes</Button> },
    ],
  },
  {
    row: 6, name: 'Button sizes', file: 'ui/Button.tsx',
    cells: [
      { state: '32', piece: <Button size="sm">Open</Button> },
      { state: '40', piece: <Button>Open</Button> },
      { state: '44', piece: <Button size="lg">Open</Button> },
      { state: 'icon', piece: <Button size="icon" aria-label="Page 1">1</Button> },
    ],
  },
  {
    row: 7, name: 'Chip (filter)', file: 'ui/Chip.tsx',
    cells: [
      { state: 'rest', piece: <Chip>Gemini</Chip> },
      { state: 'selected', piece: <Chip active>Gemini</Chip> },
      { state: 'disabled', piece: <Chip disabledReason="Gemini is not installed.">Gemini</Chip> },
      { state: 'marker', piece: <Chip marker="bg-status-running">Running (3)</Chip> },
    ],
  },
  {
    row: 8, name: 'Segmented control', file: 'ui/SegmentedControl.tsx',
    cells: [
      { state: 'selected', piece: <SegmentedControl ariaLabel="Colors" value="dark" onChange={none} options={THEMES} /> },
      { state: 'disabled', piece: <SegmentedControl ariaLabel="Colors, one greyed" value="dark" onChange={none} options={THEMES.map(o => (o.value === 'system' ? { ...o, disabledReason: 'Your system has no theme setting.' } : o))} /> },
    ],
  },
  {
    row: 9, name: 'Toggle', file: 'ui/Toggle.tsx',
    cells: [
      { state: 'off', piece: <Toggle label="Off" enabled={false} onChange={none} /> },
      { state: 'on', piece: <Toggle label="On" enabled onChange={none} /> },
      { state: 'disabled, off', piece: <Toggle label="Greyed, off" enabled={false} onChange={none} disabledReason="Needs a signed-in Claude account." /> },
      { state: 'disabled, on', piece: <Toggle label="Greyed, on" enabled onChange={none} disabledReason="Needs a signed-in Claude account." /> },
    ],
  },
  { row: 10, name: 'Label', file: 'ui/Field.tsx', cells: [{ state: 'rest', piece: <Label>Project name</Label> }] },
  {
    row: 11, name: 'Text field', file: 'ui/Field.tsx',
    cells: [
      { state: 'rest', piece: <Input aria-label="Name" defaultValue="atlas-api" /> },
      { state: 'empty', piece: <Input aria-label="Name, empty" placeholder="Project name" /> },
      { state: 'error', piece: <><Input aria-label="Name, refused" error defaultValue="atlas api" /><FieldError>No space in a name.</FieldError></> },
      { state: 'read-only', piece: <Input aria-label="Name, read-only" readOnly value="atlas-api" /> },
      { state: 'disabled', piece: <Input aria-label="Name, greyed" defaultValue="atlas-api" disabledReason="Stop its agents first." /> },
      { state: '32', piece: <Input aria-label="Name, small" compact defaultValue="atlas-api" /> },
    ],
  },
  {
    row: 12, name: 'Select, textarea, password', file: 'ui/Field.tsx',
    cells: [
      { state: 'select', piece: <Select aria-label="Branch" defaultValue="main"><option>main</option></Select> },
      { state: 'select, disabled', piece: <Select aria-label="Branch, greyed" defaultValue="main" disabledReason="This folder has no git."><option>main</option></Select> },
      { state: 'textarea', piece: <Textarea aria-label="Task" defaultValue="Write the release notes." /> },
      { state: 'textarea, error', piece: <Textarea aria-label="Task, refused" error defaultValue="Write" /> },
      { state: 'password', piece: <PasswordInput aria-label="Key" defaultValue="not-a-key" /> },
      { state: 'password, disabled', piece: <PasswordInput aria-label="Key, greyed" defaultValue="not-a-key" disabledReason="Turn the provider on first." /> },
    ],
  },
  {
    row: 13, name: 'Dropdown', file: 'ui/Dropdown.tsx',
    cells: [
      { state: 'rest', piece: <Dropdown ariaLabel="Project" value="atlas-api" onChange={none} options={PROJECTS} caption="Projects" /> },
      { state: 'empty', piece: <Dropdown ariaLabel="Project, none" value="" placeholder="Choose a project" onChange={none} options={PROJECTS} /> },
      { state: 'disabled', piece: <Dropdown ariaLabel="Project, greyed" value="atlas-api" onChange={none} options={PROJECTS} disabledReason="The chat has started." /> },
      { state: '32', piece: <Dropdown ariaLabel="Project, small" size="sm" value="atlas-api" onChange={none} options={PROJECTS} /> },
    ],
  },
  {
    row: 14, name: 'Menu picker', file: 'ui/MenuPicker.tsx',
    cells: [
      { state: 'rest', piece: <MenuPicker ariaLabel="Model" value="opus" onChange={none} options={MODELS} /> },
      { state: 'disabled', piece: <MenuPicker ariaLabel="Model, greyed" value="opus" onChange={none} options={MODELS} disabledReason="The model is set by the agent's provider." /> },
    ],
  },
  {
    row: 15, name: 'Menu row', file: 'ui/Menu.tsx',
    cells: [
      { state: 'rest', piece: openMenu('A menu', <><MenuItem>Rename</MenuItem><MenuItem>Settle</MenuItem></>) },
      { state: 'selected', piece: openMenu('A choice', <><MenuItem checked>All projects</MenuItem><MenuItem checked={false}>atlas-api</MenuItem></>) },
    ],
  },
  {
    row: 17, name: 'Agent state', file: 'ui/StatusBadge.tsx',
    cells: (['running', 'waiting', 'error', 'idle'] as const).map(tone => ({ state: tone, piece: <StatusBadge tone={tone} /> })),
  },
  {
    row: 18, name: 'Table head, pager', file: 'ui/SortHeader.tsx, ui/Pager.tsx',
    cells: [
      { state: 'not sorted', piece: <SortHeader label="Cost" direction={null} onClick={none} /> },
      { state: 'sorted', piece: <SortHeader label="Cost" direction="descending" onClick={none} /> },
      { state: 'pager', piece: <div className="w-[560px]"><Pager label="Agents" rows={5} choices={[5, 10]} onRows={none} range="6 to 10 of 23" page={2} last={5} pages={[1, 2, 3, 'gap', 5]} onPage={none} /></div> },
    ],
  },
  {
    row: 19, name: 'Waiting, page error', file: 'ui/ErrorState.tsx',
    cells: [{ state: 'error', piece: <ErrorState title="The board did not load" detail="The gateway did not answer." onRetry={none} /> }],
  },
  {
    row: 21, name: 'Tooltip', file: 'ui/Tooltip.tsx',
    cells: [{ state: 'disabled, its reason', piece: <Button size="icon" variant="ghost" aria-label="Arrange the panels" disabledReason="No agent is running">1</Button> }],
  },
  {
    row: 22, name: 'Menu, with its keys', file: 'ui/Menu.tsx',
    cells: [
      { state: 'rest', piece: openMenu('Actions', <><MenuItem keyHint="R">Rename</MenuItem><MenuItem keyHint="S">Snooze</MenuItem><MenuItem keyHint="P">Pin</MenuItem><MenuItem danger keyHint="⌫">Delete</MenuItem></>) },
      { state: 'disabled, its reason', piece: openMenu('Actions, one greyed', <><MenuItem keyHint="R">Rename</MenuItem><MenuItem danger keyHint="⌫" disabledReason="The chat is running">Delete</MenuItem></>) },
    ],
  },
];

/** The rows of the drawing with no shared piece in the app yet, or whose piece is not in the gallery yet. */
export const NOT_BUILT: ReadonlyArray<readonly [number, string]> = [
  [16, 'Page tip'],
  [20, 'Fixed pieces'],
  [23, 'Dialog'],
  [24, 'Sheet, a side panel'],
  [25, 'Toast'],
  [26, 'Banner'],
  [27, 'The ask band'],
  [28, 'Rows'],
  [29, 'Card'],
  [30, 'Badges'],
  [31, 'Empty state, with ghosts'],
  [32, 'Composer'],
  [33, 'Brand and marks'],
  [34, 'Chip sizes'],
  [35, 'Agent action button'],
  [36, 'Copy button'],
];
