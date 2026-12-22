/**
 * Names of the extension's own transaction/recovery leftovers next to content: directory
 * transactions (.xp-content-edit-*, .xp-table-save-*) and CAS publication files
 * (.<name>.xp-captured-<uuid>.original, .<name>.xp-publish-<uuid>.tmp). They are never content:
 * the tree and relation scans skip them and exports must not package them.
 */
export function isTransientContentArtifact(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('.xp-content-edit-') || lower.startsWith('.xp-table-save-') ||
    /\.xp-(captured|publish)-[0-9a-f-]{8,}\.(original|tmp)$/.test(lower);
}
