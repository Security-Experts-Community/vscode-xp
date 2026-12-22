export {};

declare global {
  interface Window {
    XpTestOutput: {
      tokenize(source: string, mode?: 'test'): { text: string; kind?: 'key' | 'string' | 'number' | 'literal' | 'keyword' | 'comment' }[];
      highlight(target: HTMLElement, source: string, mode?: 'test'): void;
      formatFullTest(source: string): string;
    };
  }
}
