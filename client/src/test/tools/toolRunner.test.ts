import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ProcessHelper } from '../../helpers/processHelper';
import { DockerToolRunner, ToolRunnerFactory } from '../../tools/toolRunner';
import { getNormalizeToolPermissionsShellCommand } from '../../tools/kbtToolPaths';

suite('ToolRunnerFactory', () => {
  test('uses explicit local mode', () => {
    assert.strictEqual(ToolRunnerFactory.resolveMode('local'), 'local');
  });

  test('uses explicit docker mode', () => {
    assert.strictEqual(ToolRunnerFactory.resolveMode('docker'), 'docker');
  });
});

suite('getNormalizeToolPermissionsShellCommand', () => {
  test('adds the execute bit only to SDK CLI files that lack it', () => {
    assert.strictEqual(
      getNormalizeToolPermissionsShellCommand('/home/coder/xp-kbt'),
      "if [ -d '/home/coder/xp-kbt/xp-sdk/cli' ]; then find '/home/coder/xp-kbt/xp-sdk/cli' -maxdepth 1 -type f ! -perm -111 -exec chmod a+x {} +; fi"
    );
  });

  test('quotes the KBT directory for the shell', () => {
    assert.ok(
      getNormalizeToolPermissionsShellCommand("/opt/it's kbt").includes(
        "'/opt/it'\\''s kbt/xp-sdk/cli'"
      )
    );
  });
});

suite('DockerToolRunner', () => {
  const workspaceHostPath = path.resolve('workspace', 'knowledgebase');

  test('builds docker exec arguments without shell command string', () => {
    const runner = new DockerToolRunner({
      containerName: 'xp-kbt',
      workspaceHostPath,
      workspaceContainerPath: '/workspaces/knowledgebase',
      kbtBaseDirectory: '/opt/xp-kbt'
    });

    assert.deepStrictEqual(
      runner.buildDockerExecArgs(
        'xp-kbt',
        '/opt/xp-kbt/extra-tools/siemj/siemj',
        ['-c', '/workspaces/knowledgebase/tmp/xp-output/siemj.conf', 'main'],
        { cwd: workspaceHostPath }
      ),
      [
        'exec',
        '-i',
        '-w',
        '/workspaces/knowledgebase',
        'xp-kbt',
        '/opt/xp-kbt/extra-tools/siemj/siemj',
        '-c',
        '/workspaces/knowledgebase/tmp/xp-output/siemj.conf',
        'main'
      ]
    );
  });

  test('propagates env vars with host->container path translation', () => {
    const runner = new DockerToolRunner({
      containerName: 'xp-kbt',
      workspaceHostPath,
      workspaceContainerPath: '/workspaces/knowledgebase',
      kbtBaseDirectory: '/opt/xp-kbt'
    });

    assert.deepStrictEqual(
      runner.buildDockerExecArgs('xp-kbt', '/opt/xp-kbt/build-tools/normalize', ['-s', 'formula.xp'], {
        env: {
          PTSIEM_SDK_ROOT: path.join(workspaceHostPath, 'sdk'),
          NON_PATH_VALUE: 'trace'
        }
      }),
      [
        'exec',
        '-i',
        '-e',
        'PTSIEM_SDK_ROOT=/workspaces/knowledgebase/sdk',
        '-e',
        'NON_PATH_VALUE=trace',
        'xp-kbt',
        '/opt/xp-kbt/build-tools/normalize',
        '-s',
        'formula.xp'
      ]
    );
  });

  test('prepares a separate SIEMJ config with only mounted paths translated', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xp-docker-config-'));
    const containerName = path.basename(root);
    const kbtBaseDirectory = '/opt/xp-kbt';
    const execute = ProcessHelper.execute;
    const dockerAvailable = DockerToolRunner['dockerAvailable'];
    try {
      const workspace = path.join(root, 'KB with spaces');
      const nested = path.join(workspace, 'external');
      fs.mkdirSync(nested, { recursive: true });

      const formula = path.join(workspace, 'packages', 'demo', 'formula.xp');
      const output = path.join(nested, 'out', 'result file.json');
      const sibling = path.join(workspace + '-copy', 'file.xp');
      const alternateRoot = workspace
        .replace(/^[a-z](?=:)/i, (drive) =>
          drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase()
        )
        .replace(/\\/g, '/');
      const alternate = alternateRoot + '/packages' + path.sep + 'UnchangedCase.xp';
      const listMember = path.join(nested, 'path,with comma');
      const opaqueJson = JSON.stringify({ path: formula, output });
      const rulesJson = JSON.stringify([formula, output, sibling]);
      const config = [
        '\uFEFF[DEFAULT]',
        '# keep ' + formula,
        '; keep ' + sibling,
        'description = keep ' + formula + ' in the log',
        'data = ' + opaqueJson,
        'rules_src = ' + rulesJson,
        'relative = relative' + path.sep + 'file',
        '',
        '[make-crgraph]',
        '  rules_src = ' + formula + ', "' + listMember + '", ' + sibling + ' # keep, ' + formula,
        '  formula = ' + formula + '  ',
        '  out : "' + output + '"  # keep ' + output,
        "  sdk = '" + workspace + "'",
        '  alternate=' + alternate,
        '  sibling=' + sibling
      ].join('\r\n');
      const expected = [
        '\uFEFF[DEFAULT]',
        '# keep ' + formula,
        '; keep ' + sibling,
        'description = keep ' + formula + ' in the log',
        'data = ' + opaqueJson,
        'rules_src = ' + rulesJson,
        'relative = relative' + path.sep + 'file',
        '',
        '[make-crgraph]',
        '  rules_src = /kb/packages/demo/formula.xp, "/nested/path,with comma", ' + sibling + ' # keep, ' + formula,
        '  formula = /kb/packages/demo/formula.xp  ',
        '  out : "/nested/out/result file.json"  # keep ' + output,
        "  sdk = '/kb'",
        '  alternate=/kb/packages/UnchangedCase.xp',
        '  sibling=' + sibling
      ].join('\r\n');
      const configPath = path.join(workspace, 'siemj.conf');
      const mappedConfigPath = configPath + '.container';
      const original = Buffer.from(config, 'utf8');
      fs.writeFileSync(configPath, original);

      const runner = new DockerToolRunner({
        containerName,
        kbtBaseDirectory,
        workspaceHostPath: workspace,
        workspaceContainerPath: '/kb',
        extraMappings: [{ hostPath: nested, containerPath: '/nested' }]
      });
      DockerToolRunner['dockerAvailable'] = false;
      const setupCalls = [
        { args: ['version'], output: '' },
        { args: ['inspect', '-f', '{{.State.Running}}', containerName], output: 'true\n' },
        {
          args: [
            'exec', containerName, 'sh', '-c',
            getNormalizeToolPermissionsShellCommand(kbtBaseDirectory)
          ],
          output: ''
        }
      ];
      let callCount = 0;
      ProcessHelper.execute = async (command, args) => {
        assert.strictEqual(command, 'docker');
        const callIndex = callCount++;
        const setup = setupCalls[callIndex];
        if (setup) {
          assert.deepStrictEqual(args, setup.args);
          assert.strictEqual(fs.existsSync(mappedConfigPath), false);
          return { exitCode: 0, output: setup.output, isInterrupted: false };
        }

        assert.strictEqual(callIndex, setupCalls.length);
        assert.deepStrictEqual(args, [
          'exec', '-i', containerName, '/opt/xp-kbt/siemj', '-c', '/kb/siemj.conf.container', 'main'
        ]);
        assert.deepStrictEqual(fs.readFileSync(mappedConfigPath), Buffer.from(expected, 'utf8'));
        assert.deepStrictEqual(fs.readFileSync(configPath), original);
        return { exitCode: 0, output: '', isInterrupted: false };
      };

      await runner.runTool('/opt/xp-kbt/siemj', ['-c', configPath, 'main']);

      assert.strictEqual(callCount, setupCalls.length + 1);
      assert.deepStrictEqual(fs.readFileSync(configPath), original);
      assert.strictEqual(fs.existsSync(mappedConfigPath), false);
    } finally {
      ProcessHelper.execute = execute;
      DockerToolRunner['dockerAvailable'] = dockerAvailable;
      DockerToolRunner['containerRunningCheckedAt'].delete(containerName);
      DockerToolRunner['permissionsNormalizedFor'].delete(`${containerName}:${kbtBaseDirectory}`);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
