import { xpFunctionBefore } from '../../helpers/xpSource';

export interface FunctionCallContext {
  name: string;
  activeParameter: number;
}

export class FunctionNameParser {
  public parse(text: string, triggerCharPosition: number): string | null {
    return this.parseCall(text, triggerCharPosition)?.name ?? null;
  }

  /** Locate the innermost open call without treating string/comment punctuation as syntax. */
  public parseCall(text: string, triggerCharPosition: number): FunctionCallContext | null {
    const prefix = text.substring(0, triggerCharPosition);
    const stack: Array<{ close: string; name?: string; activeParameter: number }> = [];
    let quote = '';
    let escaped = false;
    let inComment = false;

    for (let index = 0; index < prefix.length; index++) {
      const character = prefix[index];
      if (inComment) {
        if (character === '\n' || character === '\r') {
          inComment = false;
        }
        continue;
      }
      if (quote) {
        if (escaped) {
          escaped = false;
        } else if (character === '\\') {
          escaped = true;
        } else if (character === quote) {
          quote = '';
        }
        continue;
      }
      if (character === '#') {
        inComment = true;
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '(') {
        const name = xpFunctionBefore(prefix, index)?.name;
        stack.push({ close: ')', name, activeParameter: 0 });
      } else if (character === '[' || character === '{') {
        stack.push({ close: character === '[' ? ']' : '}', activeParameter: 0 });
      } else if (character === ')' || character === ']' || character === '}') {
        if (stack[stack.length - 1]?.close === character) {
          stack.pop();
        }
      } else if (character === ',' && stack[stack.length - 1]?.name) {
        stack[stack.length - 1].activeParameter++;
      }
    }

    if (inComment) {
      return null;
    }
    for (let index = stack.length - 1; index >= 0; index--) {
      const { name, activeParameter } = stack[index];
      if (name) return { name, activeParameter };
    }
    return null;
  }
}
