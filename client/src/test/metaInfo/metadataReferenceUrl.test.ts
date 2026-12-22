import * as assert from 'assert';
import { metadataReferenceUrl } from '../../views/metaInfo/metadataReferenceUrl';

suite('Metadata reference URLs', () => {
  test('preserves the typed URL including ports, query, percent escapes and fragment', () => {
    const addresses = [
      'https://example.test/a%2Fb?x=%2523&y=%2B+&z=a%26b#part%23a',
      'HTTP://localhost:8080/a%3fb?flag#',
      'https://[::1]:8080/path?',
      'https://пример.рф/путь?метка=%25'
    ];
    for (const address of addresses) assert.strictEqual(metadataReferenceUrl(address), address);
  });

  test('accepts only explicit well-formed HTTP or HTTPS addresses', () => {
    const invalid = [
      undefined, null, {}, 123, '', '  ', 'example.test', '//example.test', '/relative',
      'file:///example.test', 'command:xp.example', 'javascript:example()', 'data:text/plain,example',
      'https:example.test', 'https:/example.test', 'https:///example.test', 'https://?q=1',
      'https://[::1', 'https://example.test:abc', 'https://example.test:99999',
      ' https://example.test', 'https://example.test/a b', 'https://example.test/\npath',
      'https://example.test/\u007f', 'https://example.test\\path',
      'https://example.test/path?x=%', 'https://example.test/path#%xz'
    ];
    for (const address of invalid) assert.strictEqual(metadataReferenceUrl(address), undefined);
  });
});
