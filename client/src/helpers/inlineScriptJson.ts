const HTML_SCRIPT_ESCAPES: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029'
};

/** Serialize a value as a JS expression without exposing HTML/script delimiters. */
export function serializeJsonForInlineScript(value: unknown): string {
  const json = JSON.stringify(value);
  // Preserve the optional-property behavior of `${JSON.stringify(undefined)}`.
  if (json === undefined) return 'undefined';
  return json.replace(/[<>&\u2028\u2029]/g, (character) => HTML_SCRIPT_ESCAPES[character]);
}
