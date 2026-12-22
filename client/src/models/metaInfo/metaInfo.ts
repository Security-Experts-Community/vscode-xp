import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { dump, load } from 'js-yaml';
import { isDeepStrictEqual } from 'util';

import { MetaInfoEventDescription } from './metaInfoEventDescription';
import { Attack } from './attack';
import { DateHelper } from '../../helpers/dateHelper';
import { DataSource } from './dataSource';
import { FileSystemHelper } from '../../helpers/fileSystemHelper';
import { JsHelper } from '../../helpers/jsHelper';
import { ParseException } from '../parseException';
import { YamlHelper } from '../../helpers/yamlHelper';
import { Configuration } from '../configuration';

interface YamlNode {
  start: number;
  end: number;
  kind?: string;
  value?: unknown;
  children: YamlNode[];
}

export class MetaInfo {
  public static async fromFile(ruleDirFullPath: string): Promise<MetaInfo> {
    const metaInfoFullPath = path.join(ruleDirFullPath, this.METAINFO_FILENAME);

    if (!fs.existsSync(metaInfoFullPath)) {
      // Заполнение по умолчанию.
      const emptyMetainfo = new MetaInfo();
      emptyMetainfo.setDirectoryPath(ruleDirFullPath);

      const defaultRuleName = path.basename(ruleDirFullPath);
      emptyMetainfo.setName(defaultRuleName);

      return emptyMetainfo;
    }

    // Yaml parsing
    const yamlContent = await FileSystemHelper.readContentFile(metaInfoFullPath);
    const metaInfoAsInFile = YamlHelper.parse(yamlContent);

    const metaInfo = MetaInfo.create(metaInfoAsInFile);
    metaInfo.setDirectoryPath(ruleDirFullPath);
    this.sources.set(metaInfo, yamlContent);

    // Yaml comments parsing
    const commentsResult = /^########$[\s\S]+^########$/gm.exec(yamlContent);
    if (!commentsResult || commentsResult.length !== 1) {
      return metaInfo;
    }

    const comments = commentsResult[0];
    metaInfo.setComments(comments);
    return metaInfo;
  }

  public static create(metaInfoAsInFile: any): MetaInfo {
    const metaInfo = new MetaInfo();

    if (!metaInfoAsInFile) {
      return metaInfo;
    }

    // Сохраним текущее состояние файла для дальнейшего использования в процедуре сохранения.
    // Необходимо, чтобы произвольные и не относящиеся к форме поля остались в metainfo.yaml
    const stored = { ...metaInfoAsInFile };
    const filterLocation = this.filterLocation(stored);
    if (filterLocation !== stored) stored.ExpertContext = { ...filterLocation };
    metaInfo.AsInFile = Object.prototype.hasOwnProperty.call(filterLocation, 'Filter')
      ? stored : JsHelper.removeEmptyKeys(stored);

    if (metaInfoAsInFile?.Name) {
      metaInfo.setName(metaInfoAsInFile.Name);
    } else if (metaInfoAsInFile?.ContentAutoName) {
      metaInfo.setName(metaInfoAsInFile.ContentAutoName);
    } else {
      metaInfo.setName('');
    }

    const useExpertContext = Boolean(metaInfoAsInFile?.ExpertContext);
    const metaDict = useExpertContext ? metaInfoAsInFile?.ExpertContext : metaInfoAsInFile;

    if (metaDict?.Created && metaDict?.Created.length != 0) {
      const created = DateHelper.parseDate(metaDict.Created);
      metaInfo.setCreatedDate(created);
    }

    if (metaDict?.Updated && metaDict?.Updated.length != 0) {
      const updated = DateHelper.parseDate(metaDict.Updated);
      metaInfo.setUpdatedDate(updated);
    }

    const eventDescriptionsPlain = metaInfoAsInFile?.EventDescriptions as any[];
    if (eventDescriptionsPlain) {
      const eventDescriptions = eventDescriptionsPlain.map((edp) => {
        const eventDesc = new MetaInfoEventDescription();
        if (!edp.Criteria) {
          throw new ParseException('Ошибка консистентности критерия локализации');
        }

        eventDesc.setCriteria(edp.Criteria);
        eventDesc.setLocalizationId(edp.LocalizationId);
        return eventDesc;
      });

      metaInfo.addEventDescriptions(eventDescriptions);
    }

    if (metaInfoAsInFile?.ObjectId) {
      metaInfo.setObjectId(metaInfoAsInFile.ObjectId);
    }

    if (metaDict?.KnowledgeHolders) {
      metaInfo.KnowledgeHolders = metaDict.KnowledgeHolders as string[];
    }

    if (metaDict?.Usecases) {
      metaInfo.Usecases = metaDict.Usecases as string[];
    }

    if (metaDict?.Falsepositives) {
      metaInfo.Falsepositives = metaDict.Falsepositives as string[];
    }

    if (metaDict?.References) {
      metaInfo.References = metaDict.References as string[];
    }

    if (metaDict?.Improvements) {
      metaInfo.Improvements = metaDict.Improvements as string[];
    }

    if (metaDict?.DataSources) {
      metaInfo.DataSources = metaDict.DataSources as DataSource[];
    }

    if (metaDict?.ContentLabels) {
      metaInfo.ContentLabels = metaDict.ContentLabels as string[];
    }

    let attackDict = {};
    // Обратная совместимость
    if (metaInfoAsInFile?.ATTACK) {
      attackDict = metaInfoAsInFile.ATTACK;
    }

    if (metaInfoAsInFile?.ContentRelations?.Implements?.ATTACK) {
      attackDict = metaInfoAsInFile.ContentRelations.Implements.ATTACK;
    }

    if (attackDict) {
      metaInfo.ATTACK = Object.keys(attackDict).map((tactic) => {
        const ta = new Attack();
        ta.Tactic = tactic;
        ta.Techniques = attackDict[tactic];
        return ta;
      });
    }

    // Локализации если есть, для макросов
    // Filter:
    // 	Name:
    // 		ru: 'Проверяет специфичное значение для событий вайтлистинга, связанных с ...'
    // 		en: 'Checks a specific value for ... events according to the whitelisting system'
    // 	Description:
    // 		ru: 'Данный фильтр используется для сокращения повторяющейся части проверки через систему табличных списков'
    // 		en: 'This filter is used to reduce the repetitive part of the check through the table list system'
    // 	UseAsEventName: false
    const filter = filterLocation.Filter as { Name?: Record<string, unknown> } | undefined;
    if (filter) {
      const ruDescription = filter?.Name?.ru;
      if (typeof ruDescription === 'string') {
        metaInfo.setRuDescription(ruDescription);
      }

      const enDescription = filter?.Name?.en;
      if (typeof enDescription === 'string') {
        metaInfo.setEnDescription(enDescription);
      }
    }

    return metaInfo;
  }

  private static filterLocation(metaInfo: Record<string, unknown>): Record<string, unknown> {
    const context = metaInfo.ExpertContext as Record<string, unknown> | undefined;
    return context && Object.prototype.hasOwnProperty.call(context, 'Filter') ? context : metaInfo;
  }

  private updateFilterNames(metaInfo: Record<string, unknown>): void {
    const location = MetaInfo.filterLocation(metaInfo);
    const filter = location.Filter as { Name?: unknown } | undefined;
    const current = filter?.Name as Record<string, unknown> | undefined;
    const values = { ru: this.getRuDescription(), en: this.getEnDescription() };
    const edits = Object.entries(values).filter(([language, value]) => {
      if (value !== undefined && typeof value !== 'string')
        throw MetaInfo.invalidFilterField(`Filter.Name.${language}`, 'String');
      return value !== undefined && value !== current?.[language] &&
        (value !== '' || typeof current?.[language] === 'string');
    });
    if (!edits.length) return;

    const isMapping = (value: unknown) => value !== null && typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
    if (filter !== undefined && !isMapping(filter))
      throw MetaInfo.invalidFilterField('Filter', 'Mapping');
    if (current !== undefined && !isMapping(current))
      throw MetaInfo.invalidFilterField('Filter.Name', 'Mapping');

    const names = { ...current };
    for (const [language, value] of edits) {
      if (Object.prototype.hasOwnProperty.call(names, language) && typeof names[language] !== 'string')
        throw MetaInfo.invalidFilterField(`Filter.Name.${language}`, 'String');
      if (value === '') delete names[language];
      else names[language] = value;
    }
    location.Filter = { ...filter, Name: names };
  }

  private static invalidFilterField(field: string, type: 'String' | 'Mapping'): ParseException {
    return this.saveError(`FilterFieldMustBe${type}`, `${field} must be a ${type.toLowerCase()}.`, field);
  }

  private static preserveError(field: string): ParseException {
    return this.saveError('CannotEditFieldSafely', `Could not edit ${field} without changing other metadata.`, field);
  }

  private static changedOnDisk(): ParseException {
    return this.saveError('ChangedOnDisk', 'metainfo.yaml changed on disk. Reopen the editor before saving.');
  }

  private static saveError(key: string, fallback: string, ...args: string[]): ParseException {
    try {
      return new ParseException(Configuration.get().getMessage(`View.Metainfo.Message.${key}`, ...args));
    } catch {
      return new ParseException(fallback);
    }
  }

  private metadataFields(): unknown[] {
    return [
      this.Name, this.ObjectId, this.Created, this.KnowledgeHolders ?? [], this.Usecases ?? [],
      this.Falsepositives ?? [], this.References ?? [], this.Improvements ?? [], this.ContentLabels ?? [],
      this.DataSources.map(source => ({ ...source })), this.ATTACK.map(attack => ({ ...attack })),
      this.EventDescriptions.map(event => [event.getCriteria(), event.getLocalizationId()])
    ];
  }

  private async saveFilterNames(file: string, source: string, original: Record<string, unknown>): Promise<void> {
    const expected = structuredClone(original);
    this.updateFilterNames(expected);
    const oldNames = (MetaInfo.filterLocation(original).Filter as { Name?: Record<string, string> })?.Name;
    const newNames = (MetaInfo.filterLocation(expected).Filter as { Name?: Record<string, string> })?.Name;
    if (isDeepStrictEqual(oldNames, newNames)) return;

    const filterPath = MetaInfo.filterLocation(expected) === expected ? ['Filter'] : ['ExpertContext', 'Filter'];
    let updated = source;
    for (const language of ['ru', 'en']) {
      if (oldNames?.[language] !== newNames?.[language]) {
        updated = MetaInfo.editYamlField(updated, [...filterPath, 'Name', language], newNames?.[language]);
      }
    }

    const dateLocation = (expected.ExpertContext || expected) as Record<string, unknown>;
    if (typeof dateLocation.Updated === 'string' && dateLocation.Updated) {
      const formatted = DateHelper.dateToString(new Date());
      if (dateLocation.Updated !== formatted) {
        const datePath = dateLocation === expected ? ['Updated'] : ['ExpertContext', 'Updated'];
        updated = MetaInfo.editYamlField(updated, datePath, formatted);
        dateLocation.Updated = formatted;
      }
    }

    if (!isDeepStrictEqual(YamlHelper.parse(updated), expected)) {
      throw MetaInfo.preserveError('Filter.Name');
    }
    await MetaInfo.writeIfCurrent(file, source, updated);
    MetaInfo.sources.set(this, updated);
    const saved = MetaInfo.create(expected);
    this.AsInFile = saved.AsInFile;
    if (saved.Updated) this.setUpdatedDate(saved.Updated);
  }

  private static async writeIfCurrent(file: string, source: string, updated: string): Promise<void> {
    const absolute = path.resolve(file);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    const previous = this.writes.get(key);
    const write = async () => {
      let current: Buffer;
      try {
        current = await fs.promises.readFile(file);
      } catch (error) {
        if (error.code === 'ENOENT') throw this.changedOnDisk();
        throw error;
      }
      const encoding = FileSystemHelper._fileEncoding;
      const next = Buffer.from(updated, encoding);
      if (current.equals(next)) return;
      // Comparing raw bytes also rejects lossy UTF-8 decoding.
      if (!current.equals(Buffer.from(source, encoding))) {
        throw this.changedOnDisk();
      }
      await fs.promises.writeFile(file, next);
    };
    const pending = previous ? previous.then(write, write) : write();
    this.writes.set(key, pending);
    try {
      await pending;
    } finally {
      if (this.writes.get(key) === pending) this.writes.delete(key);
    }
  }

  private static editYamlField(yaml: string, fields: string[], replacement: string | undefined): string {
    // js-yaml reports offsets after stripping the BOM. Restore it after the text edit.
    const bom = yaml.startsWith('\uFEFF') ? '\uFEFF' : '';
    const source = yaml.slice(bom.length);
    const fail = (): never => {
      throw this.preserveError(fields.join('.'));
    };
    const stack: YamlNode[] = [];
    let root: YamlNode;
    load(source, { listener(event, state) {
      if (event === 'open') {
        const node = { start: state.position, end: state.position, children: [] };
        if (stack.length) stack[stack.length - 1].children.push(node);
        stack.push(node);
      } else {
        const node = stack.pop();
        Object.assign(node, { end: state.position, kind: state.kind, value: state.result });
        if (!stack.length) root = node;
      }
    } });

    const splice = (start: number, end: number, text: string) =>
      bom + source.slice(0, start) + text + source.slice(end);
    const inline = (value: unknown, quote?: "'" | '"') =>
      dump([value], { flowLevel: 0, lineWidth: -1, forceQuotes: !!quote, quotingType: quote })
        .trimEnd().slice(1, -1);
    const lineStart = (offset: number) => source.lastIndexOf('\n', offset - 1) + 1;
    const eol = source.match(/\r?\n/)?.[0] ?? os.EOL;

    let node = root;
    let owner: YamlNode;
    for (const [depth, field] of fields.entries()) {
      // When a flow mapping is probed as a block key, the listener reports a wrapper node.
      while (node?.children.length === 1 && node.value === node.children[0].value) node = node.children[0];
      if (node?.kind !== 'mapping' || node.children.length % 2 !== 0) fail();
      const entries = node.children.filter((_, index) => index % 2 === 0);
      const index = entries.findIndex(entry => entry.value === field);
      const flow = source[node.end - 1] === '}' && source.slice(node.start, node.end).trimStart().startsWith('{');
      if (index === -1) {
        const value = fields.slice(depth + 1).reduceRight<unknown>((inner, key) => ({ [key]: inner }), replacement);
        if (replacement === undefined) fail();
        const pair = `${field}: ${inline(value)}`;
        if (flow) {
          const offset = entries[0]?.start ?? node.end - 1;
          return splice(offset, offset, pair + (entries.length ? ', ' : ''));
        }
        if (!entries.length) fail();
        const offset = entries[0].start;
        const indent = source.slice(lineStart(offset), offset);
        if (!/^ *$/.test(indent)) fail();
        const header = owner && /^[ \t]*:[ \t]*(?:#[^\r\n]*)?\r?\n/.exec(source.slice(owner.end));
        if (header) {
          const insertion = owner.end + header[0].length;
          return splice(insertion, insertion, indent + pair + eol);
        }
        return splice(offset, offset, pair + eol + indent);
      }

      const key = entries[index];
      const value = node.children[index * 2 + 1];
      if (depth < fields.length - 1) {
        owner = key;
        node = value;
        continue;
      }

      const token = source.slice(value.start, value.end).trimEnd();
      const trimmed = token.trimStart();
      const start = value.start + token.length - trimmed.length;
      const end = value.start + token.length;
      if (typeof value.value !== 'string' || /[\r\n]/.test(token) || /^[!&*|>]/.test(trimmed) ||
          !/^[ \t]*:[ \t]*$/.test(source.slice(key.end, start))) fail();
      if (replacement !== undefined) {
        const quote = trimmed[0] === "'" || trimmed[0] === '"' ? trimmed[0] : undefined;
        return splice(start, end, inline(replacement, quote));
      }
      if (flow) {
        const after = /^[ \t]*,/.exec(source.slice(end));
        if (after) return splice(key.start, end + after[0].length, '');
        const before = /,[ \t]*$/.exec(source.slice(node.start, key.start));
        if (before) return splice(key.start - before[0].length, end, '');
        if (entries.length === 1) return splice(key.start, end, '');
        fail();
      }
      const startOfLine = lineStart(key.start);
      const indent = source.slice(startOfLine, key.start);
      if (!/^ *$/.test(indent)) fail();
      const suffix = /^[ \t]*(#[^\r\n]*)?(?:\r?\n|$)/.exec(source.slice(end));
      if (!suffix) fail();
      const cleared = splice(suffix[1] ? key.start : startOfLine, end + (suffix[1] ? 0 : suffix[0].length), '');
      if (entries.length > 1) return cleared;
      if (!owner) fail();
      const colon = /^[ \t]*:/.exec(source.slice(owner.end));
      if (!colon) fail();
      const offset = bom.length + owner.end + colon[0].length;
      return cleared.slice(0, offset) + ' {}' + cleared.slice(offset);
    }
    return fail();
  }

  /// Описания правила.
  public setRuDescription(description: string): void {
    this.ruDescription = description;
  }

  public setEnDescription(description: string): void {
    this.enDescription = description;
  }

  public getRuDescription(): string {
    return this.ruDescription;
  }

  public getEnDescription(): string {
    return this.enDescription;
  }

  public toObject(): any {
    return this;
  }

  public setComments(comments: string): void {
    this.comments = comments;
  }

  public getComments(): string {
    return this.comments;
  }

  public setDirectoryPath(dirPath: string): void {
    this.directoryPath = dirPath;
  }

  public getDirectoryPath(): string {
    return this.directoryPath;
  }

  public setCreatedDate(date: Date): void {
    this.Created = date;
    this.FormattedCreated = DateHelper.dateToString(date);
  }

  public getCreatedDate(): Date {
    return this.Created;
  }

  public setUpdatedDate(date: Date): void {
    this.Updated = date;
    this.FormattedUpdated = DateHelper.dateToString(date);
  }

  public getUpdatedDate(): Date {
    return this.Updated;
  }

  public setName(name: string): void {
    this.Name = name;
  }

  public getName(): string | undefined {
    return this.Name;
  }

  public setObjectId(objectId: string): void {
    this.ObjectId = objectId;
  }

  public getObjectId(): string | undefined {
    return this.ObjectId;
  }

  public setUseCases(usecase: string[]): void {
    if (!usecase) {
      this.Usecases = [];
      return;
    }

    if (usecase.length == 1 && usecase[0] == '') {
      this.Usecases = [];
      return;
    }

    this.Usecases = usecase;
  }

  public getUseCases(): string[] {
    return this.Usecases;
  }

  public setKnowledgeHolders(knowledgeHolders: string[]): void {
    if (!knowledgeHolders) {
      this.KnowledgeHolders = [];
      return;
    }

    if (knowledgeHolders.length == 1 && knowledgeHolders[0] == '') {
      this.KnowledgeHolders = [];
      return;
    }

    this.KnowledgeHolders = knowledgeHolders;
  }

  public getKnowledgeHolders(): string[] {
    return this.KnowledgeHolders;
  }

  public setImprovements(improvements: string[]): void {
    if (!improvements) {
      this.Improvements = [];
      return;
    }

    if (improvements.length == 1 && improvements[0] == '') {
      this.Improvements = [];
      return;
    }

    this.Improvements = improvements;
  }

  public getImprovements(): string[] {
    return this.Improvements;
  }

  public setDataSources(dataSources: DataSource[]): void {
    if (!dataSources) {
      this.DataSources = [];
      return;
    }

    this.DataSources = dataSources;
  }

  public getDataSources(): DataSource[] {
    return this.DataSources;
  }

  public setFalsePositives(falsepositives: string[]): void {
    if (!falsepositives) {
      this.Falsepositives = [];
      return;
    }

    if (falsepositives.length == 1 && falsepositives[0] == '') {
      this.Falsepositives = [];
      return;
    }

    this.Falsepositives = falsepositives;
  }

  public getFalsePositives(): string[] {
    return this.Falsepositives;
  }

  public setReferences(references: string[]): void {
    if (!references) {
      this.References = [];
      return;
    }

    if (references.length == 1 && references[0] == '') {
      this.References = [];
      return;
    }

    this.References = references;
  }

  public getReferences(): string[] {
    return this.References;
  }

  public getAttacks(): Attack[] {
    return this.ATTACK;
  }

  public setAttacks(attacks: Attack[]): void {
    this.ATTACK = attacks;
  }

  public addEventDescriptions(eventDescriptions: MetaInfoEventDescription[]): void {
    const existingLocalizations = this.EventDescriptions.map((metainfoED) => {
      return metainfoED.getLocalizationId();
    });
    eventDescriptions.forEach((ed) => {
      if (!existingLocalizations.includes(ed.getLocalizationId())) {
        this.EventDescriptions.push(ed);
      }
    });
    //this.EventDescriptions.push(...eventDescription);
  }

  public getEventDescriptions(): MetaInfoEventDescription[] {
    return this.EventDescriptions;
  }

  public setEventDescriptions(eventDescriptions: MetaInfoEventDescription[]): void {
    this.EventDescriptions = [];
    this.addEventDescriptions(eventDescriptions);
  }

  public clearEventDescriptions(): void {
    this.EventDescriptions = [];
  }

  /**
   * Сериализует метаинформацию в yaml.
   * @param currentYaml текущее содержимое файла, отступы которого надо сохранить
   */
  public async toString(currentYaml?: string): Promise<string> {
    this.updateFilterNames(this.AsInFile);
    this.setUpdatedDate(new Date());

    // Если дата создания не задана, то будет текущая.
    if (!this.Created) {
      this.setCreatedDate(this.Updated);
    }

    // Для начального заполнения берем текущее состояние файла.
    // Далее будем менять известные нам поля, а неизвестные останутся как есть.
    const metaInfoObject = this.AsInFile;

    if (this.Name) metaInfoObject['ContentAutoName'] = this.Name;

    if (!metaInfoObject['ExpertContext']) {
      metaInfoObject['ExpertContext'] = {};
    }
    metaInfoObject['ExpertContext']['Created'] = DateHelper.dateToString(this.Created);
    metaInfoObject['ExpertContext']['Updated'] = DateHelper.dateToString(this.Updated);

    if (this.ObjectId) {
      metaInfoObject['ObjectId'] = this.ObjectId;
    }

    if (this.KnowledgeHolders) {
      metaInfoObject['ExpertContext']['KnowledgeHolders'] = this.KnowledgeHolders;
    }

    if (this.Usecases) {
      metaInfoObject['ExpertContext']['Usecases'] = this.Usecases;
    }

    if (this.Falsepositives) {
      metaInfoObject['ExpertContext']['Falsepositives'] = this.Falsepositives;
    }

    if (this.References) {
      metaInfoObject['ExpertContext']['References'] = this.References;
    }

    if (this.Improvements) {
      metaInfoObject['ExpertContext']['Improvements'] = this.Improvements;
    }
    if (this.ContentLabels) {
      metaInfoObject['ContentLabels'] = this.ContentLabels;
    }

    if (this.EventDescriptions.length != 0) {
      metaInfoObject['EventDescriptions'] = this.EventDescriptions.map(function (ed, index) {
        return { Criteria: ed.getCriteria(), LocalizationId: ed.getLocalizationId() };
      });
    }

    const attackPlain = {};
    this.ATTACK.forEach((attack) => {
      const tactic = attack.Tactic as string;
      const techniques = attack.Techniques as string[];

      if (!attackPlain[tactic]) attackPlain[tactic] = [];
      attackPlain[tactic] = attackPlain[tactic].concat(techniques);
    });

    if (!JsHelper.isEmptyObj(attackPlain)) {
      if (metaInfoObject['ContentRelations']) {
        if (!metaInfoObject['ContentRelations']['Implements']) {
          metaInfoObject['ContentRelations']['Implements'] = {};
        }
      } else {
        metaInfoObject['ContentRelations'] = { Implements: {} };
      }
      metaInfoObject['ContentRelations']['Implements']['ATTACK'] = attackPlain;
    }
    // else {
    // 	delete metaInfoObject["ContentRelations"];
    // }

    if (this.DataSources.length != 0) {
      metaInfoObject['ExpertContext']['DataSources'] = this.DataSources.map(source => {
        if (!Array.isArray(source?.EventID)) return source;
        return { ...source, EventID: source.EventID.map(id => {
          if (typeof id !== 'string' || !/^(?:0|[1-9]\d*)$/.test(id)) return id;
          const number = Number(id);
          return Number.isSafeInteger(number) ? number : id;
        }) };
      });
    } else {
      delete metaInfoObject['ExpertContext']['DataSources'];
    }

    return YamlHelper.stringify(metaInfoObject, undefined, currentYaml);
  }

  public async save(ruleDirectoryFullPath?: string): Promise<void> {
    let metaInfoFullPath: string;
    if (ruleDirectoryFullPath) {
      metaInfoFullPath = path.join(ruleDirectoryFullPath, MetaInfo.METAINFO_FILENAME);
    } else {
      metaInfoFullPath = path.join(this.getDirectoryPath(), MetaInfo.METAINFO_FILENAME);
    }

    const source = this.directoryPath && !path.relative(this.directoryPath, path.dirname(metaInfoFullPath))
      ? MetaInfo.sources.get(this) : undefined;
    const filterSave = source !== undefined && (
      Object.prototype.hasOwnProperty.call(MetaInfo.filterLocation(this.AsInFile), 'Filter') ||
      this.getRuDescription() !== undefined || this.getEnDescription() !== undefined
    );
    if (filterSave) {
      const original = YamlHelper.parse(source) ?? {};
      if (isDeepStrictEqual(this.metadataFields(), MetaInfo.create(original).metadataFields()) &&
          this.getComments() === /^########$[\s\S]+^########$/gm.exec(source)?.[0]) {
        return this.saveFilterNames(metaInfoFullPath, source, original);
      }
    }

    const currentYamlFileContent = fs.existsSync(metaInfoFullPath)
      ? await FileSystemHelper.readContentFile(metaInfoFullPath)
      : undefined;
    if (filterSave && currentYamlFileContent !== source) {
      throw MetaInfo.changedOnDisk();
    }

    // Combine yaml file content
    const yamlContent = await this.toString(currentYamlFileContent);
    const yamlComments = this.getComments();
    let yamlFileContent: string;
    if (yamlComments) {
      if (yamlContent.endsWith(os.EOL)) {
        yamlFileContent = yamlContent + yamlComments;
      } else {
        yamlFileContent = yamlContent + os.EOL + yamlComments;
      }
    } else {
      yamlFileContent = yamlContent;
      if (yamlComments === undefined && currentYamlFileContent && this.directoryPath &&
          !path.relative(this.directoryPath, path.dirname(metaInfoFullPath)) &&
          Object.prototype.hasOwnProperty.call(MetaInfo.filterLocation(this.AsInFile), 'Filter')) {
        yamlFileContent = MetaInfo.preserveFilterFooter(currentYamlFileContent, yamlContent);
      }
    }

    // Дата обновления меняется при каждой сериализации, поэтому без других изменений
    // не перезаписываем файл, чтобы не изменить его форматирование.
    if (
      currentYamlFileContent &&
      YamlHelper.isSameContent(currentYamlFileContent, yamlFileContent, MetaInfo.removeUpdatedDate)
    ) {
      return;
    }

    if (filterSave) await MetaInfo.writeIfCurrent(metaInfoFullPath, source, yamlFileContent);
    else await FileSystemHelper.writeContentFileIfChanged(metaInfoFullPath, yamlFileContent);
    if (source !== undefined) MetaInfo.sources.set(this, yamlFileContent);
  }

  private static preserveFilterFooter(currentYaml: string, savedYaml: string): string {
    // Only standalone, unindented comments at the end of the current file.
    const lines = currentYaml.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let start = lines.length, hasComment = false;
    while (start > 0) {
      const line = lines[start - 1];
      if (line.startsWith('#')) hasComment = true;
      else if (line.trim()) break;
      start--;
    }
    if (!hasComment) return savedYaml;
    const footer = lines.slice(start).join('');
    if (savedYaml.endsWith(footer)) return savedYaml;
    const withFooter = savedYaml + (savedYaml.endsWith('\n') ? '' : os.EOL) + footer;
    try {
      const before = YamlHelper.parse(currentYaml);
      const withoutFooter = YamlHelper.parse(currentYaml.slice(0, -footer.length));
      if (isDeepStrictEqual(before, withoutFooter) &&
          isDeepStrictEqual(YamlHelper.parse(savedYaml), YamlHelper.parse(withFooter))) return withFooter;
    } catch { /* Leave a fragment in place only when it is safe to treat it as comments. */ }
    return savedYaml;
  }

  private static removeUpdatedDate(metaInfoObject: any): void {
    delete metaInfoObject?.Updated;
    delete metaInfoObject?.ExpertContext?.Updated;
  }

  public correctEventIds(metaInfoContent: string): string {
    if (!metaInfoContent) {
      return '';
    }
    const eventIdItemRegExp = /- ['"](\d+)['"]$/gm;

    let curResult: RegExpExecArray | null;
    while ((curResult = eventIdItemRegExp.exec(metaInfoContent))) {
      if (curResult.length != 2) continue;

      const eventIdFull = curResult[0];
      const eventId = curResult[1];

      metaInfoContent = metaInfoContent.replace(eventIdFull, `- ${eventId}`);
    }
    return metaInfoContent;
  }

  public static METAINFO_FILENAME = 'metainfo.yaml';

  private static readonly sources = new WeakMap<MetaInfo, string>();
  private static readonly writes = new Map<string, Promise<void>>();

  private comments: string;
  private directoryPath: string;
  private ruDescription: string;
  private enDescription: string;

  private Created: Date;
  private Updated: Date;
  private FormattedCreated: string;
  private FormattedUpdated: string;
  private Name: string | undefined = undefined;
  private ObjectId: string | undefined = undefined;

  private KnowledgeHolders: string[];
  private Usecases: string[];
  private References: string[];
  private Falsepositives: string[];
  private Improvements: string[];

  private DataSources: DataSource[] = [];
  private ATTACK: Attack[] = [];
  private EventDescriptions: MetaInfoEventDescription[] = [];
  private ContentLabels: string[];

  private AsInFile: any = {};
}
