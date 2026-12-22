import * as assert from 'assert';
import * as path from 'path';
import { parseGitChanges } from '../../models/diagnostics/gitChanges';
import { GitBranchComparisonError, parseGitBranchChanges } from '../../models/diagnostics/gitBranchComparison';

suite('Changed-content record parsing without a Git process', () => {
  const repository = path.resolve('fake-repository');
  const content = path.join(repository, 'kb');
  const before = 'kb/Имя с пробелами/rule.co';
  const inside = 'kb/Другое имя/rule.co';
  const outside = 'kb-other/rule.co';
  const absolute = (file: string) => path.join(repository, file);

  test('status records retain rename direction and exclude sibling KBs', () => {
    const records = ['R  ' + inside, before, '?? ' + outside, ''].join('\0');
    assert.deepStrictEqual(parseGitChanges(records, repository, content), [{
      path: absolute(inside), previousPath: absolute(before), status: 'R '
    }]);
  });

  test('a branch rename outside the selected KB appears as a removal', () => {
    const records = ['R100', before, outside, ''].join('\0');
    assert.deepStrictEqual(parseGitBranchChanges(records, repository, content), [{
      path: absolute(before), status: 'D '
    }]);
    assert.throws(() => parseGitBranchChanges(['R100', before, ''].join('\0'), repository, content),
      /missing its destination/);
  });

  test('an unsafe path invalidates the response rather than populating a foreign scope', () => {
    assert.throws(() => parseGitChanges('?? ../foreign/rule.co\0', repository, content), /outside the repository/);
    assert.throws(() => parseGitBranchChanges('A\0../foreign/rule.co\0', repository, content),
      GitBranchComparisonError);
  });
});
