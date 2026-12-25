import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChangesService } from '../../agentApi/changesService';
import { AgentJobRegistry } from '../../agentApi/jobs';
import { LocalizationService } from '../../agentApi/localizationService';
import { OperationCoordinator } from '../../agentApi/operationCoordinator';
import { TargetResolver } from '../../agentApi/targetResolver';
import { WorkspaceIdentity } from '../../agentApi/workspaceIdentity';
import { YamlHelper } from '../../helpers/yamlHelper';
import { Configuration } from '../../models/configuration';
import { TestResultsStore } from '../../models/tests/testResultsStore';

suite('MCP content checks and localization saves', () => {
  let root: string;
  let resolver: TargetResolver;
  let coordinator: OperationCoordinator;

  setup(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xp-agent-checks-')));
    resolver = new TargetResolver({
      resolveRoot: () => ({ rootId: 'fixture', rootPath: root, workspacePath: root })
    } as WorkspaceIdentity);
    coordinator = new OperationCoordinator();
  });
  teardown(() => {
    coordinator.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('removing the last translation clears its criterion in both preview and saved metadata', async () => {
    const owner = path.join(root, 'Rule');
    fs.mkdirSync(path.join(owner, 'i18n'), { recursive: true });
    fs.writeFileSync(path.join(owner, 'rule.co'), 'rule Rule:\n  event E:\n    key: object\n');
    const metadata = path.join(owner, 'metainfo.yaml');
    const original = [
      'ContentAutoName: Rule', 'ObjectId: PT-CR-1 # keep', 'ExpertContext:',
      '  Created: 2020-01-01', '  Updated: 2020-01-01', 'EventDescriptions:',
      '- Criteria: correlation_name == "Rule"', '  LocalizationId: corrname_Rule', ''
    ].join('\n');
    fs.writeFileSync(metadata, original);
    for (const language of ['ru', 'en']) {
      fs.writeFileSync(path.join(owner, 'i18n', `i18n_${language}.yaml`),
        'Description: Test\nEventDescriptions:\n- LocalizationId: corrname_Rule\n  EventDescription: One\n');
    }

    const service = new LocalizationService(resolver, coordinator);
    const draft = { RuDescription: 'Test', EnDescription: 'Test', Criteria: [],
      RuLocalizations: [], EnLocalizations: [], LocalizationIds: [] };
    const preview = await service.preview({ path: 'Rule' }, draft);
    assert.equal(preview.files.length, 3);
    assert.equal(fs.readFileSync(metadata, 'utf8'), original);
    for (const file of preview.files) assert.deepEqual(YamlHelper.parse(file.after.text).EventDescriptions ?? [], []);

    await service.apply({ path: 'Rule', draft, expectedEtag: preview.etag });
    for (const file of preview.files) {
      const saved = fs.readFileSync(path.join(root, file.file), 'utf8');
      assert.deepEqual(YamlHelper.parse(saved).EventDescriptions ?? [], []);
      assert.equal(saved, file.after.text);
    }
    assert.match(fs.readFileSync(metadata, 'utf8'), /ObjectId: PT-CR-1 # keep/);
  });

  test('structure-only checks inspect a rule with saved tests without starting a test run', async function () {
    this.timeout(10000);
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const owner = path.join(root, 'packages', 'Package', 'enrichment_rules', 'Rule');
    fs.mkdirSync(path.join(owner, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(owner, 'rule.en'), 'enrichment Rule:');
    fs.writeFileSync(path.join(owner, 'metainfo.yaml'), 'ObjectId: PT-ER-1\n');
    fs.writeFileSync(path.join(owner, 'tests', 'test_conds_1.tc'), '# test');
    fs.writeFileSync(path.join(owner, 'tests', 'raw_events_1.json'), '{}\n');
    const jobs = new AgentJobRegistry();
    const service = new ChangesService({} as Configuration, resolver, jobs, coordinator);
    const getStore = TestResultsStore.get;
    TestResultsStore.get = () => assert.fail('Unexpected test run during structure check');
    try {
      const { jobId } = await service.check({ mode: 'own', structure: true, unit: false, integration: false });
      const job = jobs.get(jobId);
      await job.settled;
      assert.equal(job.snapshot().state, 'completed', job.snapshot().error?.message);
      const result = job.resultSnapshot() as { checkedContent: number; records: unknown[] };
      assert.equal(result.checkedContent, 1);
      assert.deepEqual(result.records, []);
    } finally {
      TestResultsStore.get = getStore;
      jobs.dispose();
      service.dispose();
    }
  });
});
