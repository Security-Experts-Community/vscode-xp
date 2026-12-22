import type * as vscode from 'vscode';
import { BaseUnitTest } from './baseUnitTest';

/** A single unit run (one ecatest / evt-tests / normalizer process) never legitimately takes this long. */
export const UNIT_TEST_TIMEOUT_MS = 10 * 60 * 1000;

export class UnitTestOptions {
  /** Overrides the configured NF unit mode for a replay or an explicit localization control. */
  useAppendix?: boolean;
  /** Stops the SDK process: the unit editor's Cancel, or a closed panel. */
  cancellationToken?: vscode.CancellationToken;
}

export interface UnitTestRunner {
  run(unitTest: BaseUnitTest, options?: UnitTestOptions): Promise<BaseUnitTest>;
}
