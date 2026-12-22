import { TestScenario } from './testScenario';

function maskScenarioComments(source: string): string {
  // Preserve UTF-16 offsets used by TestScenario and the original JSON slices.
  const characters = source.split('');
  let quote = '';
  let escaped = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '#' || source.slice(index, index + 2) === '//') {
      while (index < source.length && source[index] !== '\n') characters[index++] = ' ';
      index--;
    } else if (source.slice(index, index + 2) === '/*') {
      characters[index++] = ' ';
      characters[index] = ' ';
      while (++index < source.length && source.slice(index, index + 2) !== '*/')
        if (source[index] !== '\n' && source[index] !== '\r') characters[index] = ' ';
      if (index < source.length) {
        characters[index++] = ' ';
        characters[index] = ' ';
      }
    }
  }
  return characters.join('');
}

/** Actual bare event JSON only: never expectations, table setup or commented examples. */
export function scenarioInputEvents(source: string): Record<string, unknown>[] {
  const masked = maskScenarioComments(source);
  const scenario = new TestScenario(masked);
  return scenario.directives.flatMap((directive) => {
    if (directive.kind !== 'input' || directive.jsonStart === undefined) return [];
    if (masked.slice(directive.start, directive.jsonStart).trim()) return [];
    const event: unknown = JSON.parse(source.slice(directive.jsonStart, directive.jsonEnd));
    return event && typeof event === 'object' && !Array.isArray(event)
      ? [event as Record<string, unknown>] : [];
  });
}
