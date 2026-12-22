/**
 * Only standalone process records carry exit codes. A failed XP assertion also
 * prints user-controlled strings and expected JSON, including literal status text.
 * NaN keeps a malformed status record on the failure path.
 */
export function subprocessExitCodes(output: string): number[] {
  const values: number[] = [];
  if (!output || !output.includes('SUBPROCESS EXIT CODE')) return values;
  const marker = /^[ \t]*(?:\[[^\]\r\n]+\][ \t]*)?(?:SIEMJ(?: \[Err\])?[ \t]*::[ \t]*)*(?:-+[ \t]*)?SUBPROCESS EXIT CODE\b([^\r\n]*)/gm;
  for (const match of output.matchAll(marker)) {
    const value = /^[ \t]*:[ \t]*(-?\d+)(?:[ \t]+-+)?[ \t]*$/.exec(match[1]);
    values.push(value ? Number(value[1]) : NaN);
  }
  return values;
}
