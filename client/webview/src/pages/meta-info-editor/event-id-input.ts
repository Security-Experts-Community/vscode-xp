/** Keep Event IDs as strings: event names and IDs with leading zeroes are valid. */
export function parseEventIdInput(value: string, existing: readonly string[] = []): string[] {
  const known = new Set(existing);
  return value.split(',').map(id => id.trim()).filter(id => {
    if (!id || known.has(id)) return false;
    known.add(id);
    return true;
  });
}
