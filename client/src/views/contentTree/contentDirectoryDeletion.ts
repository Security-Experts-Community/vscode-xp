const fileSetStage = /^\.xp-file-set-[A-Za-z0-9]{6}$/;
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const adjacentStage = new RegExp('^\\..+\\.xp-(?:publish-' + uuid + '\\.tmp|captured-' + uuid + '\\.original)$');

/** A generic delete event can describe a directory with no per-file events. */
export function isPossibleContentDirectoryDeletion(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]/);
  if (!/^(?:packages|objects|common)$/i.test(segments[0]) || segments.includes('..')) return false;
  const name = segments[segments.length - 1];
  if (segments.some(segment => /^(?:tests|i18n)$/i.test(segment)) ||
      /\.(?:xp|co|en|agr|flt|tl|yaml|yml|txt|js|json|sc|tc)$/i.test(name)) return false;
  // ContentFileSetTransaction stages under the owner; ContentFilePublisher also
  // uses adjacent paths. VS Code can report both kinds long after Save returns.
  return !segments.slice(1).some(segment => fileSetStage.test(segment)) && !adjacentStage.test(name);
}
