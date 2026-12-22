import type { LocalizationDiagnosticInput } from './sdkLocalizationDiagnostics';

/** A pipeline stream contains normalized inputs and subrule emits as well as owner emits.
 * None of those other producers can be localized against a correlation's metadata.
 * Keep original output ordinals for result details and missing-field context checks.
 */
export function localizationOwnerInputs(
  rulePath: string, declaredName: string|undefined, testPath: string,
  events: Record<string, unknown>[]
): LocalizationDiagnosticInput[] {
  const correlation = /\.co$/i.test(rulePath);
  const normalization = /\.xp$/i.test(rulePath);
  if (!correlation && !normalization) return [];
  return events.map((event, eventIndex) => ({testPath,eventIndex,event})).filter(input =>
    correlation ? !!declaredName && input.event.correlation_name === declaredName : !input.event.correlation_name);
}
