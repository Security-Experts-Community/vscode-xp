import { proxy, useSnapshot } from 'valtio';
import { RuleType, UnitTest, UnitTestTableIssues } from '~/types';

export type State = {
  ruleType: RuleType;
  ruleData: string;
  defaultInputData: string;
  defaultExpectationData: string;
  tests: UnitTest[];
  openedTestNumber: number;
  openedTestIndex: number;
  openedTest: UnitTest | undefined;
  isEditorValid: boolean;
  operationId?: string;
  isBusy: boolean;
  tableIssues: Record<number, UnitTestTableIssues>;
  reservedTestNumbers: number[];
};

export const state = proxy<State>({
  ruleType: 'correlation',
  ruleData: '',
  defaultInputData: '',
  defaultExpectationData: '',
  tests: [],
  tableIssues: {},
  reservedTestNumbers: [],
  get isBusy(): boolean { return state.operationId !== undefined; },
  openedTestIndex: 0,
  get openedTestNumber(): number {
    return state.openedTest?.number ?? 0;
  },
  get openedTest(): UnitTest | undefined {
    return state.tests[state.openedTestIndex];
  },
  get isEditorValid(): boolean {
    return state.tests.every((test) => !!test.inputData);
  }
});

export const actions = {
  beginOperation(): string | undefined {
    if (state.isBusy) return undefined;
    const id = `unit-operation-${++operationSequence}`;
    state.operationId = id;
    return id;
  },

  finishOperation(id?: string): boolean {
    if (!id || state.operationId !== id) return false;
    state.operationId = undefined;
    return true;
  },

  setData(tests: UnitTest[], reservedTestNumbers: number[] = []) {
    state.tableIssues = {};
    const openedNumber = state.openedTest?.number;
    state.reservedTestNumbers = [...reservedTestNumbers];
    state.tests = tests.map((test, index) => ({ ...test, number: test.number ?? index + 1, clientResultToken: nextResultToken() }));
    const retainedIndex = state.tests.findIndex(test => test.number === openedNumber);
    if (retainedIndex >= 0) state.openedTestIndex = retainedIndex;
    state.openedTestIndex = Math.max(0, Math.min(state.openedTestIndex, state.tests.length - 1));
  },

  setTableIssues(drafts: UnitTestTableIssues[]) {
    state.tableIssues = {};
    for (const draft of drafts) {
      const current = state.tests.find(test => test.number === draft.number);
      // A delayed validation reply must not describe a newer text/form draft.
      if (current && current.inputData === draft.inputData && current.expectationData === draft.expectationData)
        state.tableIssues[draft.number] = draft;
    }
  },

  setRuleType(ruleType: RuleType) {
    state.ruleType = ruleType;
  },

  setRuleData(ruleData: string) {
    state.ruleData = ruleData;
  },

  setDefaultInputData(defaultInputData: string) {
    state.defaultInputData = defaultInputData;
  },

  setDefaultExpectationData(defaultExpectationData: string) {
    state.defaultExpectationData = defaultExpectationData;
  },

  openTest(testIndex: number) {
    if (Number.isInteger(testIndex) && testIndex >= 0 && testIndex < state.tests.length)
      state.openedTestIndex = testIndex;
  },

  addTest() {
    state.tests.push(generateTest());
  },

  updateTest(testIndex: number, test: Partial<UnitTest>) {
    const current = state.tests[testIndex];
    if (!Number.isInteger(testIndex) || !current) return;
    const edited = (test.inputData !== undefined && test.inputData !== current.inputData) ||
      (test.expectationData !== undefined && test.expectationData !== current.expectationData);
    Object.assign(current, test);
    if (edited) {
      delete state.tableIssues[current.number ?? testIndex + 1];
      current.status = 'Unknown';
      current.actualData = '';
      current.feedback = undefined;
      current.clientResultToken = nextResultToken();
    }
  },

  applyTestResult(result: Partial<UnitTest> & { testNumber: number;
    resultInput?: string; resultExpectation?: string; resultToken?: string }) {
    const index = state.tests.findIndex(test => test.number === result.testNumber);
    const current = state.tests[index];
    if (!Number.isInteger(index) || !current) return false;
    if (result.resultInput !== current.inputData || result.resultExpectation !== current.expectationData ||
      (result.resultToken !== undefined && result.resultToken !== current.clientResultToken)) return false;
    // Only setState may load source input. A late result must never overwrite a user's draft.
    const update: Partial<UnitTest> = {};
    if (result.status !== undefined) update.status = result.status;
    if (result.actualData !== undefined) update.actualData = result.actualData;
    if (result.feedback !== undefined || result.status==='Unknown') update.feedback = result.feedback;
    if (result.expectationData !== undefined) update.expectationData = result.expectationData;
    actions.updateTest(index, update);
    return true;
  },

  deleteTest(testIndex: number) {
    if (!Number.isInteger(testIndex) || testIndex < 0 || testIndex >= state.tests.length) return;
    state.tests.splice(testIndex, 1);
    state.tableIssues = {};
    if (testIndex < state.openedTestIndex) state.openedTestIndex--;
    state.openedTestIndex = Math.max(0, Math.min(state.openedTestIndex, state.tests.length - 1));
  }
};

let resultSequence = 0;
let operationSequence = 0;
const nextResultToken = () => `unit-${++resultSequence}`;

const nextTestNumber = (): number => {
  const used = new Set([...state.reservedTestNumbers, ...state.tests.map(test => test.number)]);
  let number = 1;
  while (used.has(number)) number++;
  return number;
};

const generateTest = (): UnitTest => ({
  number: nextTestNumber(),
  status: 'Unknown',
  inputData: state.defaultInputData,
  expectationData: state.defaultExpectationData,
  actualData: '',
  clientResultToken: nextResultToken()
});

export const useActions = (): typeof actions => actions;
export const useEditor = (): ReturnType<typeof useSnapshot<State>> => useSnapshot(state);
