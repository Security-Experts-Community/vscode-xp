import * as os from 'os';

import { ContentFileAdmission } from '../../../helpers/contentFileAdmission';
import { DialogHelper } from '../../../helpers/dialogHelper';
import { restoreEditorLines } from '../../../helpers/editorLines';
import { TestHelper } from '../../../helpers/testHelper';
import { Command, RuleCommandParams } from '../../../models/command/command';
import { XpException } from '../../../models/xpException';
import { IntegrationTest } from '../../../models/tests/integrationTest';
import { TestScenario } from '../../../helpers/testScenario';
import { compactJsonLiterals } from '../../../helpers/jsonNumberSafety';

/** Collapse only the multiline JSON bodies added by the textarea's formatter. */
function compactEditorScenario(scenario: TestScenario): string {
  let result = '';
  let position = 0;
  for (const { jsonStart, jsonEnd } of scenario.directives) {
    if (jsonStart === undefined || jsonEnd === undefined) continue;
    const body = scenario.source.slice(jsonStart, jsonEnd);
    if (!/[\r\n]/.test(body)) continue;
    result += scenario.source.slice(position, jsonStart) + compactJsonLiterals(body);
    position = jsonEnd;
  }
  return result + scenario.source.slice(position);
}

export interface SaveAllCommandParams extends RuleCommandParams {
  testNumber: number;
  tests: any[];
  admission?: ContentFileAdmission;
  skipUnchanged?: boolean;
}

export class SaveAllCommand extends Command {
  constructor(private params: SaveAllCommandParams) {
    super();
  }

  public async execute(): Promise<boolean> {
    const config = this.params.config;

    const activeTestNumber = this.params.testNumber;
    if (!Number.isSafeInteger(activeTestNumber) || activeTestNumber < 1) {
      throw new XpException(config.getMessage('View.IntegrationTests.Message.InvalidTestNumber', activeTestNumber));
    }

    const rule = this.params.rule;
    const oldTests = rule.getIntegrationTests();
    const newTests = this.getNewTests(oldTests);
    const previous = new Map(oldTests.map(test => [test.getNumber(), test]));
    if (this.params.skipUnchanged && newTests.length === previous.size && newTests.every(test => {
      const oldTest = previous.get(test.getNumber());
      return oldTest && test.hasSameContent(oldTest);
    })) return false;

    const admission = this.params.admission ?? new ContentFileAdmission();
    if (!this.params.admission) {
      // Standalone callers still need the old model's byte fence. The editor
      // session supplies a broader snapshot covering the whole form.
      for (const test of oldTests) {
        admission.plan(test.getTestCodeFilePath(), undefined, Buffer.from(test.getTestCode(), 'utf8'));
        admission.plan(test.getRawEventsFilePath(), undefined, Buffer.from(test.getRawEvents(), 'utf8'));
      }
    }

    // The bound backend model must continue to describe disk if publication fails.
    await rule.saveIntegrationTests(undefined, newTests, admission);
    rule.setIntegrationTests(newTests);

    if (!this.params.admission) DialogHelper.showInfo(
      config.getMessage('View.IntegrationTests.Message.TestsSavedSuccessfully')
    );
    return true;
  }

  private getNewTests(oldTests = this.params.rule.getIntegrationTests()): IntegrationTest[] {
    const plainTests = this.params.tests;
    // Older internal callers may omit every ID only for a complete contiguous list.
    const legacy = plainTests.every(test => test && !Object.prototype.hasOwnProperty.call(test, 'number')) &&
      plainTests.length === oldTests.length && oldTests.every((test, i) => test.getNumber() === i + 1);
    const previous = new Map(oldTests.map(test => [test.getNumber(), test]));
    const seen = new Set<number>();
    return plainTests.map((plainTest, index) => {
      const id = legacy ? index + 1 : plainTest?.number;
      const number = typeof id === 'string' && /^[1-9]\d*$/.test(id) ? Number(id) : id;
      if (!Number.isSafeInteger(number) || number < 1 || seen.has(number)) {
        throw new XpException(this.params.config.getMessage('View.IntegrationTests.Message.InvalidTestNumbers'));
      }
      seen.add(number);

      let rawEvents = plainTest.rawEvents;
      if (typeof rawEvents !== 'string' || !rawEvents.trim()) {
        throw new XpException(
          this.params.config.getMessage(
            'View.IntegrationTests.Message.SaveWithoutRawEvents',
            number
          )
        );
      }

      const testCode = plainTest.testCode;
      if (typeof testCode !== 'string' || !testCode) {
        throw new XpException(
          this.params.config.getMessage(
            'View.IntegrationTests.Message.SaveWithoutTestCode',
            number
          )
        );
      }
      // Bind the owner before copying a verified result. Assigning the owner
      // later invalidates the result even when Save did not change a byte.
      const newTest = IntegrationTest.create(number, this.params.rule.getDirectoryPath?.());
      const oldTest = previous.get(number);

      const sourceRaw = oldTest?.getRawEvents();
      if (sourceRaw === undefined) rawEvents = rawEvents.replace(/(?<!\\)\r?\n/g, os.EOL);
      else if (rawEvents !== sourceRaw) rawEvents = restoreEditorLines(sourceRaw, sourceRaw, rawEvents, os.EOL);
      newTest.setRawEvents(rawEvents);

      newTest.setTestCode(this.testCodeForSave(testCode, oldTest?.getTestCode(), number));

      // The textarea does not carry provenance. Only reuse the backend cache for unchanged raw.
      if (oldTest) {
        newTest.copyNormalizedEventsFrom(oldTest);
        IntegrationTest.updateTestStatus(oldTest, newTest);
      }

      return newTest;
    });

  }

  private testCodeForSave(editorCode: string, oldCode: string | undefined, number: number): string {
    // The form transports LF; edits use the file's line ending if it has one.
    const eol = oldCode?.match(/\r\n|\n|\r/)?.[0] ?? os.EOL;
    const draft = editorCode.replace(/\r\n|\n|\r/g, eol);
    let scenario: TestScenario;
    let canonical: string;
    try {
      scenario = new TestScenario(draft);
      if (scenario.directives.some(({ jsonEnd }) => jsonEnd !== undefined && /^[\t ]*,/.test(draft.slice(jsonEnd)))) {
        throw new SyntaxError('Unexpected comma after the test JSON object.');
      }
      canonical = TestScenario.canonical(draft);
    } catch (error) {
      throw new XpException(this.params.config.getMessage('View.IntegrationTests.Message.InvalidJsonInTestCode'), error);
    }
    if (!scenario.directives.some(directive => directive.kind === 'expectation' && directive.cardinality)) {
      throw new XpException(this.params.config.getMessage('View.IntegrationTests.Message.InvalidTestCode', number));
    }
    const compact = compactEditorScenario(scenario);
    if (oldCode === undefined) return compact;
    try {
      if (canonical === TestScenario.canonical(oldCode)) return oldCode;
      const previous = compactEditorScenario(new TestScenario(oldCode));
      const visible = compactEditorScenario(new TestScenario(TestHelper.formatTestCodeAndEvents(previous)));
      const restored = restoreEditorLines(previous, visible, compact, eol);
      if (restored !== compact && TestScenario.canonical(restored) === canonical) return restored;
    } catch { /* The valid draft can repair a malformed saved scenario. */ }
    return compact;
  }
}
