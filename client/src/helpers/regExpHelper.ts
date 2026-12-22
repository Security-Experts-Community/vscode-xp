import * as vscode from 'vscode';
import { maskXpSource, xpFunctionBefore } from './xpSource';
import { FileSystemHelper } from './fileSystemHelper';
import { extractJsonObjects, parseSiemj2Events } from './siemj2EventsParser';

export interface IResultTestFiles {
  detailedReportFilePath: string;
  actualEventsFilePath: string;
}

export class RegExpHelper {
  public static getExpectSectionRegExp(): RegExp {
    return /expect\s*(\d+|not|any)\s*{(.*)}/gm;
  }

  private static v1Output(ruleName: string, testNumber: number | undefined, suffix: string): RegExp {
    const owner = ruleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const number = testNumber === undefined ? String.raw`\d+` : String(testNumber);
    return new RegExp(String.raw`(?:^|[\\/])${owner}[\\/](?:tests[\\/])?raw_events_${number}_norm_(?:agg_)?${suffix}\.json$`, 'i');
  }

  public static getEnrichedNormTestEventsFileNameV1(ruleName: string, testNumber?: number): RegExp {
    return this.v1Output(ruleName, testNumber, 'enr');
  }

  public static getEnrichedCorrTestEventsFileNameV1(ruleName: string, testNumber?: number): RegExp {
    return this.v1Output(ruleName, testNumber, 'enr_corr?_(?:agg_)?enr');
  }

  public static getEnrichedCorrTestEventsFileNameV2(_ruleName: string, testNumber?: number): RegExp {
    // SIEMJ 2 normally reports a per-run reports/tests directory without the owner name.
    const number = testNumber === undefined ? String.raw`\d+` : String(testNumber);
    return new RegExp(String.raw`(?:^|[\\/])test_conds_${number}_(?:events|result)\.txt$`, 'i');
  }

  /** A test number alone cannot disambiguate multiple pipeline owners. */
  private static singleOwnerReports(files: Iterable<string>): Map<string, IResultTestFiles> {
    const results = new Map<string, IResultTestFiles>();
    const refused = new Set<string>();
    for (const file of files) {
      const match = /(?:^|[\\/])test_conds_(\d+)_(result|events)\.txt$/i.exec(file);
      if (!match || refused.has(match[1])) continue;
      const number = match[1];
      const field = match[2].toLowerCase() === 'events' ? 'actualEventsFilePath' : 'detailedReportFilePath';
      const pair = results.get(number) ?? { actualEventsFilePath: '', detailedReportFilePath: '' };
      const previous = pair.actualEventsFilePath || pair.detailedReportFilePath;
      const directory = (value: string) => value.replace(/\\/g, '/').replace(/[^/]+$/, '');
      if (pair[field] || (previous && directory(previous) !== directory(file))) {
        refused.add(number);
        results.delete(number);
        continue;
      }
      pair[field] = file;
      results.set(number, pair);
    }
    return results;
  }

  public static getEnrichedCorrTestEventsFileNameNew(
    consoleOutput: string
  ): Map<string, IResultTestFiles> {
    const files: string[] = [];
    const marker = /^(?:TEST_PIPELINE :: )?(?:\[[\d:., -]+\][ \t]*)?(Detailed report|Actual events):[ \t]+(.+?)[ \t]*$/gm;
    for (const match of consoleOutput.matchAll(marker)) {
      if (match[1] === 'Detailed report' ? /_result\.txt$/i.test(match[2]) : /_events\.txt$/i.test(match[2]))
        files.push(match[2]);
    }
    return this.singleOwnerReports(files);
  }

  public static getEnrichedCorrTestEventsFileNameFromDirectory(
    directoryPath: string
  ): Map<string, IResultTestFiles> {
    return this.singleOwnerReports(FileSystemHelper.getRecursiveFilesSync(directoryPath));
  }

  public static getCorrTestEventsFileName(ruleName: string, testNumber?: number): RegExp {
    return this.v1Output(ruleName, testNumber, 'enr_corr?');
  }

  public static getSingleExpectEvent(text: string): string {
    const result = /expect\s*(?:\d+|not|any)\s*({.*})/gm.exec(text);

    if (!result || result.length !== 2) {
      return null;
    }

    return result[1];
  }

  public static parseJsonsFromMultilineString(str: string): string[] {
    return extractJsonObjects(str || '', undefined, true);
  }

  public static parseJsonsFromMultilineStringSIEMJ2(str: string): string {
    const events = parseSiemj2Events(str);
    return events.length === 1 ? events[0] : '';
  }

  /**
   * Выделяет из текста все вхождения первой группы
   * @param inputText входной текст
   * @param regExp регулярное выражение с захватом одной группы
   * @returns список выделенных подстрок
   */
  public static getAllStrings(inputText: string, regExp: RegExp): string[] {
    const strings: string[] = [];
    let curResult: RegExpExecArray | null;
    while ((curResult = regExp.exec(inputText))) {
      if (curResult.length !== 2) {
        continue;
      }
      const curValue = curResult[1];
      strings.push(curValue);
    }

    return strings;
  }

  /**
   * Заменяет выражение подходящее под регулярку на содержимое первой группы.
   * @param inputText
   * @param regExp
   * @returns результирующая строка.
   */
  public static replaceAllStrings(inputText: string, regExp: RegExp): string {
    if (!inputText) {
      return '';
    }
    let curResult: RegExpExecArray | null;
    while ((curResult = regExp.exec(inputText))) {
      const arrayElement = curResult[0];
      const firstGroup = curResult[1];

      inputText = inputText.replace(arrayElement, firstGroup);
    }
    return inputText;
  }

  /**
   * Парсит элементы по регулярному выражение и собирает их в единый список.
   * Регулярное выражение собирает значение первой группы и только они попадают в массив.
   * @param text строка
   * @param regExp регулярное выражение с заполненной второй группой
   * @returns
   */
  public static parseValues(text: string, reg: string | RegExp, flags: string): string[] {
    const values: string[] = [];
    let parseResult: RegExpExecArray | null;

    const regExp = new RegExp(reg, flags);
    while ((parseResult = regExp.exec(text))) {
      if (parseResult.length != 2) {
        continue;
      }

      const value: string = parseResult[1];
      values.push(value);
    }
    return values;
  }

  /**
   * Парсить js-массивы ([1, 2, 3]) из строки по регулярному выражению и объединяет их в единый список.
   * Регулярное выражение собирает значение первой группы и только они попадают в массив.
   * @param text строка
   * @param regExp регулярное выражение с заполненной второй группой
   * @returns совокупный список всех элементов
   */
  public static parseJsArrays(text: string, reg: string | RegExp, flags: string): string[] {
    let parseResult: RegExpExecArray | null;
    const regExp = new RegExp(reg, flags);
    const elements: string[] = [];
    while ((parseResult = regExp.exec(text))) {
      if (parseResult.length != 2) {
        continue;
      }

      const array: string = parseResult[1];
      // Чистим от возможных комментариев.
      // [
      // 	"Super_Duper_SubRule", # Тут есть комментарий
      // ];
      let elementsResult: RegExpExecArray | null;

      const elementRegExp = /(?<!#.*?)"(\w+?)"/gm;
      while ((elementsResult = elementRegExp.exec(array))) {
        if (elementsResult.length != 2) {
          continue;
        }
        const currElem = elementsResult[1];
        elements.push(currElem);
      }
    }

    return elements;
  }

  public static parseFunctionCalls(
    text: string,
    lineNumber: number,
    functionNames: string[],
    positionAt?: (offset: number) => vscode.Position
  ): vscode.Range[] {
    const code = maskXpSource(text);
    const known = new Set(functionNames);
    const functionCalls: vscode.Range[] = [];
    const position = positionAt ?? (offset => new vscode.Position(lineNumber, offset));
    for (let open = code.indexOf('('); open >= 0; open = code.indexOf('(', open + 1)) {
      const match = xpFunctionBefore(code, open);
      if (!match || !known.has(match.name)) continue;
      functionCalls.push(new vscode.Range(position(match.start), position(match.start + match.name.length)));
    }
    return functionCalls;
  }
}
