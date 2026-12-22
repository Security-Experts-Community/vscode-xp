/** The DOM normalizes CRLF and CR to LF. Preserve the actual source for lines
 * which the user saw unchanged, even if the form sorted JSON keys for display.
 * Do not map by value across cases or infer a match for a changed line. */
export function restoreEditorLines(source: string, displayed: string, submitted: string, fallback: string): string {
  const lf = (value: string) => value.replace(/\r\n?/g, '\n');
  const before = lf(displayed), after = lf(submitted);
  if (before === after) return source;
  const signature = source.startsWith('\uFEFF') && displayed.startsWith('\uFEFF') && submitted.startsWith('\uFEFF')
    ? '\uFEFF' : '';
  const original = lf(source.slice(signature.length)).split('\n');
  const view = before.slice(signature.length).split('\n');
  const edited = after.slice(signature.length).split('\n');
  if (original.length !== view.length) return submitted;
  const endings = source.match(/\r\n?|\n/g) ?? [];
  const eol = endings[0] ?? fallback;
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(view.length, edited.length) && view[prefix] === edited[prefix]) prefix++;
  while (suffix < Math.min(view.length, edited.length) - prefix &&
    view[view.length - 1 - suffix] === edited[edited.length - 1 - suffix]) suffix++;

  return signature + edited.map((line, index) => {
    const old = index < prefix || view.length === edited.length ? index :
      index >= edited.length - suffix ? view.length - (edited.length - index) : -1;
    const body = old >= 0 && view[old] === line ? original[old] : line;
    return index === edited.length - 1 ? body : body + (endings[old] ?? eol);
  }).join('');
}
