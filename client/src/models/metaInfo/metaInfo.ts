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

interface MetadataWrite {
  file: string;
  content: string;
  expectedBytes: Buffer | undefined;
  markSaved(): void;
}

export class MetaInfo {
  public static async fromFile(
    ruleDirFullPath: string,
    parseYaml: (text: string) => unknown = text => YamlHelper.parse(text)
  ): Promise<MetaInfo> {
    const metaInfoFullPath = path.join(ruleDirFullPath, this.METAINFO_FILENAME);
    const bytes = await this.readBytes(metaInfoFullPath);

    if (bytes === undefined) {
      // Заполнение по умолчанию.
      const emptyMetainfo = new MetaInfo();
      emptyMetainfo.setDirectoryPath(ruleDirFullPath);

      const defaultRuleName = path.basename(ruleDirFullPath);
      emptyMetainfo.setName(defaultRuleName);
      this.sources.set(emptyMetainfo, { file: metaInfoFullPath, bytes });

      return emptyMetainfo;
    }

    // Yaml parsing
    const yamlContent = bytes.toString('utf8');
    const metaInfoAsInFile = parseYaml(yamlContent);

    const metaInfo = MetaInfo.create(metaInfoAsInFile);
    metaInfo.setDirectoryPath(ruleDirFullPath);
    this.sources.set(metaInfo, { file: metaInfoFullPath, bytes });

    // Yaml comments parsing
    metaInfo.setComments(this.readComments(yamlContent));
    return metaInfo;
  }

  private static readComments(yaml: string): string | undefined {
    return /^########\r?$[\s\S]+^########(?=\r?$)/gm.exec(yaml)?.[0];
  }

  private static async readBytes(file: string): Promise<Buffer | undefined> {
    try { return await fs.promises.readFile(file); }
    catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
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
   * Сериализует метаинформацию в YAML.
   * @param currentYaml текущее содержимое файла, оформление которого надо сохранить
   */
  public async toString(currentYaml?: string): Promise<string> {
    const saved = currentYaml === undefined ? undefined : MetaInfo.parseMapping(currentYaml);
    return this.render(currentYaml, saved, saved === undefined ? undefined : MetaInfo.create(saved));
  }

  private static parseMapping(yaml: string): Record<string, any> {
    const value = YamlHelper.parse(yaml);
    if (value === undefined) return {};
    if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
      throw new ParseException('Expected a YAML mapping in metainfo.yaml.');
    }
    return value;
  }

  private static metadataDraft(source: Record<string, any>): Record<string, any> {
    const draft = structuredClone(source);
    // Keep an edit to these mappings from changing another field with the same YAML anchor.
    for (const key of ['ExpertContext', 'ContentRelations']) {
      if (draft[key] && Object.getPrototypeOf(draft[key]) === Object.prototype) draft[key] = { ...draft[key] };
    }
    if (draft.ContentRelations?.Implements && Object.getPrototypeOf(draft.ContentRelations.Implements) === Object.prototype) {
      draft.ContentRelations.Implements = { ...draft.ContentRelations.Implements };
    }
    return draft;
  }

  private async render(
    source: string | undefined, saved: Record<string, any> | undefined, baseline: MetaInfo | undefined,
    commentsChanged = false
  ): Promise<string> {
    const metadata = MetaInfo.metadataDraft(saved ?? this.AsInFile);
    this.updateFilterNames(metadata);
    const inPlace = saved !== undefined;
    const filterLocation = MetaInfo.filterLocation(metadata);
    const hasFilter = Object.prototype.hasOwnProperty.call(filterLocation, 'Filter');
    const changed = (left: unknown, right: unknown) => !baseline || !isDeepStrictEqual(left, right);
    const changedList = (left: unknown[] | undefined, right: unknown[] | undefined) => changed(left ?? [], right ?? []);
    const context = (key: string) => {
      if (inPlace && (Object.prototype.hasOwnProperty.call(metadata, key) ||
          Object.prototype.hasOwnProperty.call(metadata.ExpertContext ?? {}, key))) {
        return metadata.ExpertContext && (Object.prototype.hasOwnProperty.call(metadata.ExpertContext, key) ||
          !Object.prototype.hasOwnProperty.call(metadata, key)) ? metadata.ExpertContext : metadata;
      }
      metadata.ExpertContext ??= {};
      if (Object.getPrototypeOf(metadata.ExpertContext) !== Object.prototype) {
        throw MetaInfo.preserveError('ExpertContext');
      }
      return metadata.ExpertContext;
    };

    if (this.Name && changed(this.Name, baseline?.Name)) {
      const key = inPlace && metadata.Name ? 'Name' : 'ContentAutoName';
      metadata[key] = this.Name;
    }
    if (this.ObjectId && changed(this.ObjectId, baseline?.ObjectId)) metadata.ObjectId = this.ObjectId;
    for (const key of ['KnowledgeHolders', 'Usecases', 'Falsepositives', 'References', 'Improvements'] as const) {
      if (this[key] && changedList(this[key], baseline?.[key])) context(key)[key] = this[key];
    }
    if (this.ContentLabels && changedList(this.ContentLabels, baseline?.ContentLabels)) {
      if (inPlace && Object.prototype.hasOwnProperty.call(metadata.ExpertContext ?? {}, 'ContentLabels')) {
        metadata.ExpertContext.ContentLabels = this.ContentLabels;
      } else {
        metadata.ContentLabels = this.ContentLabels;
      }
    }

    const entries = this.EventDescriptions.map(description => ({
      Criteria: description.getCriteria(), LocalizationId: description.getLocalizationId()
    }));
    const previous = Array.isArray(metadata.EventDescriptions) ? metadata.EventDescriptions : [];
    const baselineEntries = baseline?.EventDescriptions.map(description => ({
      Criteria: description.getCriteria(), LocalizationId: description.getLocalizationId()
    }));
    if (changed(entries, baselineEntries) && (entries.length || (baseline && previous.length))) {
      const matches = YamlHelper.matchMetadataDescriptions(previous, entries);
      metadata.EventDescriptions = entries.map((entry, index) => ({ ...previous[matches[index]], ...entry }));
    }

    const techniques: Record<string, string[]> = Object.create(null);
    if (changedList(this.ATTACK.map(attack => ({ ...attack })), baseline?.ATTACK.map(attack => ({ ...attack })))) {
      for (const attack of this.ATTACK) {
        techniques[attack.Tactic] = (techniques[attack.Tactic] ?? []).concat(attack.Techniques);
      }
      if (!JsHelper.isEmptyObj(techniques)) {
        if (inPlace && metadata.ATTACK && !metadata.ContentRelations?.Implements?.ATTACK) {
          metadata.ATTACK = { ...techniques };
        } else {
          metadata.ContentRelations ??= {};
          metadata.ContentRelations.Implements ??= {};
          metadata.ContentRelations.Implements.ATTACK = { ...techniques };
        }
      }
    }

    const sources = this.DataSources.map(source => ({ ...source }));
    if (changed(sources, baseline?.DataSources.map(source => ({ ...source })))) {
      const prior = saved?.ExpertContext?.DataSources ?? saved?.DataSources;
      if (sources.length) {
        context('DataSources').DataSources = sources.map(item => {
          if (!Array.isArray(item.EventID) || prior?.some?.(value => isDeepStrictEqual(value, item))) return item;
          return { ...item, EventID: item.EventID.map(id => {
            if (typeof id !== 'string' || !/^(?:0|[1-9]\d*)$/.test(id)) return id;
            const number = Number(id);
            return Number.isSafeInteger(number) ? number : id;
          }) };
        });
      } else if (metadata.ExpertContext?.DataSources !== undefined || metadata.DataSources !== undefined) {
        delete context('DataSources').DataSources;
      }
    }

    const createdChanged = this.Created && !Object.is(this.Created.getTime(), baseline?.Created?.getTime());
    if (saved && isDeepStrictEqual(metadata, saved) && !createdChanged && !commentsChanged) return source;
    const today = DateHelper.dateToString(new Date());
    const dateLocation = (metadata.ExpertContext || metadata) as Record<string, unknown>;
    if (hasFilter && inPlace) {
      // Preserve the filter format, including absent dates and the old root layout.
      if (typeof dateLocation.Updated === 'string' && dateLocation.Updated) dateLocation.Updated = today;
      if (createdChanged) context('Created').Created = DateHelper.dateToString(this.Created);
    } else {
      const dates = context('Created');
      if (typeof dates.Created !== 'string' || createdChanged) {
        dates.Created = this.Created ? DateHelper.dateToString(this.Created) : today;
      }
      context('Updated').Updated = today;
    }

    if (source === undefined) return YamlHelper.stringify(metadata);

    // Keep the exact filter tokens for insertions, deletions and mixed edits. The
    // shared metadata patcher handles every remaining change in the same draft.
    let localized = source;
    if (hasFilter) {
      const oldNames = (MetaInfo.filterLocation(saved).Filter as { Name?: Record<string, string> })?.Name;
      const newNames = (filterLocation.Filter as { Name?: Record<string, string> })?.Name;
      const filterPath = filterLocation === metadata ? ['Filter'] : ['ExpertContext', 'Filter'];
      for (const language of ['ru', 'en']) {
        if (oldNames?.[language] !== newNames?.[language]) {
          localized = MetaInfo.editYamlField(localized, [...filterPath, 'Name', language], newNames?.[language]);
        }
      }
      if (localized !== source) {
        const originalDateLocation = saved.ExpertContext || saved;
        const expected = MetaInfo.metadataDraft(saved);
        this.updateFilterNames(expected);
        if (originalDateLocation.Updated !== dateLocation.Updated) {
          const path = dateLocation === metadata ? ['Updated'] : ['ExpertContext', 'Updated'];
          localized = MetaInfo.editYamlField(localized, path, today);
          (expected.ExpertContext || expected).Updated = today;
        }
        if (!isDeepStrictEqual(YamlHelper.parse(localized), expected)) throw MetaInfo.preserveError('Filter.Name');
        if (isDeepStrictEqual(expected, metadata)) return localized;
      }
    }
    return YamlHelper.patchPreservingComments(metadata, localized, 'metadata');
  }

  public async save(ruleDirectoryFullPath?: string): Promise<void> {
    const file = this.filePath(ruleDirectoryFullPath);
    const draft = this.copyForSave();
    const key = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
    const write = async () => {
      const result = await this.prepareWrite(file, draft);
      if (!result) return;
      if (result.expectedBytes?.toString('utf8') !== result.content) {
        await FileSystemHelper.writeContentFileIfChanged(file, result.content, { bytes: result.expectedBytes });
      }
      result.markSaved();
    };
    const previous = MetaInfo.writes.get(key);
    const pending = previous ? previous.then(write, write) : write();
    MetaInfo.writes.set(key, pending);
    try {
      await pending;
    } finally {
      if (MetaInfo.writes.get(key) === pending) MetaInfo.writes.delete(key);
    }
  }

  public async serializeForSave(ruleDirectoryFullPath?: string): Promise<MetadataWrite> {
    const write = await this.prepareWrite(this.filePath(ruleDirectoryFullPath), this.copyForSave());
    if (!write) throw MetaInfo.changedOnDisk();
    return write;
  }

  /** A separate draft keeps the same original file revision for conflict checks. */
  public copyForEdit(): MetaInfo {
    const copy = this.copyForSave();
    const source = MetaInfo.sources.get(this);
    if (source) MetaInfo.sources.set(copy, source);
    return copy;
  }

  private filePath(directory?: string): string {
    return path.join(directory ?? this.getDirectoryPath(), MetaInfo.METAINFO_FILENAME);
  }

  private copyForSave(): MetaInfo {
    const { EventDescriptions, ...fields } = this;
    return Object.assign(new MetaInfo(), structuredClone(fields), {
      EventDescriptions: EventDescriptions.map(description => Object.assign(new MetaInfoEventDescription(), description))
    });
  }

  private async prepareWrite(file: string, draft: MetaInfo): Promise<MetadataWrite | undefined> {
    const snapshot = MetaInfo.sources.get(this);
    const original = snapshot && !path.relative(snapshot.file, file) ? snapshot : undefined;
    const expectedBytes = await MetaInfo.readBytes(file);
    const current = expectedBytes?.toString('utf8');
    if (expectedBytes && !Buffer.from(current, 'utf8').equals(expectedBytes)) throw MetaInfo.changedOnDisk();
    const source = original ? original.bytes?.toString('utf8') : current;
    const saved = source === undefined ? undefined : MetaInfo.parseMapping(source);
    const baseline = original && saved !== undefined ? MetaInfo.create(saved) : undefined;
    const originalComments = source === undefined ? undefined : MetaInfo.readComments(source);
    const commentsChanged = draft.comments !== originalComments && (draft.comments !== undefined || !!original);
    let content = await draft.render(source, saved, baseline, commentsChanged);
    if (commentsChanged) {
      const eol = source?.match(/\r?\n/)?.[0] ?? os.EOL;
      const comments = draft.comments?.replace(/\r?\n/g, eol) ?? '';
      if (originalComments) {
        if (!content.includes(originalComments)) throw MetaInfo.preserveError('metainfo.yaml');
        content = content.replace(originalComments, () => comments);
      } else if (comments && !content.includes(comments)) {
        content += (content.endsWith('\n') ? '' : eol) + comments;
      }
    }
    if (original) {
      // A no-op keeps its snapshot, including after an external edit or removal.
      if (content === source) return current === undefined ? undefined
        : { file, content: current, expectedBytes, markSaved() { /* No write. */ } };
      if (!isDeepStrictEqual(original.bytes, expectedBytes) && content !== current) throw MetaInfo.changedOnDisk();
    }
    const bytes = Buffer.from(content, 'utf8');
    const stored = content === source ? saved : MetaInfo.parseMapping(content);
    const dates = stored?.ExpertContext || stored;
    const created = dates?.Created && dates.Created.length !== 0 ? DateHelper.parseDate(dates.Created) : undefined;
    const updated = dates?.Updated && dates.Updated.length !== 0 ? DateHelper.parseDate(dates.Updated) : undefined;
    const markSaved = () => {
      if (MetaInfo.sources.get(this) !== snapshot || (snapshot && !original)) return;
      MetaInfo.sources.set(this, { file, bytes });
      this.AsInFile = stored;
      if (created && this.Created === undefined) this.setCreatedDate(created);
      if (updated) this.setUpdatedDate(updated);
    };
    return { file, content, expectedBytes, markSaved };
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

  private static readonly sources = new WeakMap<MetaInfo, { file: string; bytes: Buffer | undefined }>();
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
