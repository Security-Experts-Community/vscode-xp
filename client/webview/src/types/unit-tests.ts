import { RuleType } from './common';
import type { TestTableIssue } from '../../../src/helpers/testTableModel';
import type {UnitTestFeedback} from '../../../src/models/tests/testResultTypes';

export type UnitTestTableIssues = {
  number: number;
  inputData: string;
  expectationData: string;
  inputIssues: TestTableIssue[];
  expectationIssues: TestTableIssue[];
};

export type UnitTestsDto = {
  ruleType: RuleType;
  ruleData: string;
  tests: UnitTest[];
  defaultInputData: string;
  defaultExpectationData: string;
  reservedTestNumbers?: number[];
};

export type UnitTest = {
  /** Stable on-disk case ID; the array index is only its position in the editor. */
  number?: number;
  testNumber?: number;
  /** Editor-only identity/revision; never written to a test fixture. */
  clientResultToken?: string;
  status: 'Unknown' | 'Success' | 'Failed';
  inputData: string;
  expectationData: string;
  actualData: string;
  unrecognizedSource?: string;
  feedback?: UnitTestFeedback;
};
