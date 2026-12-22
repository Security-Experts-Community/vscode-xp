// Types for communication between extension and webviews

import { MetadataProfile, MetaInfoDependency, MetaInfoDto, TableListDto, UnitTest, UnitTestsDto, UnitTestTableIssues } from '.';
import type { MetadataValidationIssue } from '../../../src/views/metaInfo/metadataEditorValidation';

/**
 * Messages webview pages send to the extension
 */
export type RequestMessage =
  // Shared commands between all pages
  | { command: 'documentIsReady' }

  // Unit Test Editor
  | {
      command: 'UnitTestEditor.saveAllTests';
      operationId?: string;
      payload: {
        tests: UnitTest[];
      };
    }
  | {
      command: 'UnitTestEditor.runAllTests';
      operationId?: string;
      payload: {
        tests: UnitTest[];
      };
    }
  | {
      command: 'UnitTestEditor.runTest';
      operationId?: string;
      payload: {
        testNumber: number;
        tests: UnitTest[];
      };
    }
  | {
      command: 'UnitTestEditor.updateExpectation';
      operationId?: string;
      payload: {
        testNumber: number;
        tests: UnitTest[];
      };
    }
  | { command: 'UnitTestEditor.updateAllExpectations'; operationId?: string; payload: { tests: UnitTest[] } }
  | { command: 'UnitTestEditor.openRuleCode' }
  | { command: 'UnitTestEditor.openScenarioSource'; payload: { testNumber: number } }
  | { command: 'UnitTestEditor.showResults' }

  // Table List Editor
  | { command: 'TableListEditor.saveTableList'; payload: TableListDto }
  | { command: 'TableListEditor.checkRegex'; payload: { requestId: string; patterns: string[]; sample: string } }

  // Meta Info Editor
  | { command: 'MetaInfoEditor.saveMetaInfo'; payload: MetaInfoDto }
  | { command: 'MetaInfoEditor.copyReference' | 'MetaInfoEditor.openReference'; payload: { value: string } }
  | { command: 'MetaInfoEditor.openFileByObjectId'; payload: { objectId: string; name: string } }
  | { command: 'MetaInfoEditor.pickDependency'; payload: { category: string; query: string; previousId: string } }
  // Any form editor: open/close one of its own source files beside it (the host resolves the id)
  | { command: 'XpEditor.toggleSourceFile'; payload: { file: string } };

/**
 * Messages the extension sends to the webview pages
 */
export type ResponseMessage =
  // Any message
  | ({ command: '*' } & Record<string, unknown>)

  // Unit Test Editor
  | { command: 'UnitTestEditor.setState'; payload: UnitTestsDto }
  | { command: 'UnitTestEditor.operationFinished'; operationId?: string }
  | { command: 'UnitTestEditor.tableIssues'; payload: { drafts: UnitTestTableIssues[] } }
  | {
      command: 'UnitTestEditor.updateTest';
      payload: Partial<UnitTest> & Required<Pick<UnitTest, 'testNumber'>> & {
        resultInput?: string; resultExpectation?: string; resultToken?: string; expectationSaved?:boolean;
      };
    }

  // Table List Editor
  | { command: 'TableListEditor.setState'; payload: TableListDto }
  | { command: 'TableListEditor.saveTableList' }
  | { command: 'TableListEditor.regexResult'; payload: { requestId: string; error?: string;
      results?: { pattern: string; valid: boolean; match?: string; error?: string }[] } }

  // Meta Info Editor
  | { command: 'MetaInfoEditor.setState'; payload: { metaInfo: MetaInfoDto; author: string; profile: MetadataProfile } }
  | { command: 'MetaInfoEditor.saveFinished'; payload: { saved: boolean; validationIssue?: MetadataValidationIssue } }
  | { command: 'MetaInfoEditor.dependencyPicked'; payload: { dependency: MetaInfoDependency; query: string; previousId: string } };
