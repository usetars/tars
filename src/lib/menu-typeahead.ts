/**
 * The row a menu goes to when the start of its word is typed, or -1 for none. The same letter again goes round the rows
 * that start with it; a second letter narrows, from the row the first one reached.
 */
export function typeaheadIndex(rows: readonly string[], from: number, typed: string): number {
  const text = typed.toLowerCase();
  const cycling = [...text].every(letter => letter === text[0]);
  const start = cycling ? text[0] : text;
  const first = cycling ? from + 1 : Math.max(from, 0);
  for (let k = 0; k < rows.length; k++) {
    const i = (first + k) % rows.length;
    if (rows[i].toLowerCase().startsWith(start)) return i;
  }
  return -1;
}
