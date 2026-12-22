import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { TestScenario } from '../../helpers/testScenario';
import { isUnfilledLocalizationText } from '../localization/localizationQuickCheck';

// Cached YAML and already completed reads can occupy a whole event-loop turn.
// Give VS Code an opportunity to deliver cancellation and UI events between files.
function inspectionBudget(): () => Promise<void> | undefined {
  let resume = performance.now() + 24;
  return () => {
    if (performance.now() < resume) return;
    return new Promise<void>((done) => setImmediate(() => {
      resume = performance.now() + 24;
      done();
    }));
  };
}

export interface RepositoryFinding {
  code: string;
  severity: 'error' | 'warning' | 'info';
  path: string;
  message: string;
  testPath?: string;
  eventIndex?: number;
  language?: string;
  localizationId?: string;
  /** Zero-based location of the actual metadata key, when supplied by the YAML parser. */
  line?: number;
  column?: number;
  length?: number;
  objectId?: string;
  relatedPaths?: string[];
  unknownFields?: string[];
  placeholderDifference?: {ruOnly:string[];enOnly:string[]};
}

export interface ObjectIdInspection {
  completed: boolean;
  metadataFiles: number;
  checkedFiles: number;
  findings: RepositoryFinding[];
}

/** ObjectId is metadata identity, not a rule's runtime id or a filter declaration name. */
export async function inspectRepositoryObjectIds(
  files: readonly { path: string; code?: string; size?: number }[],
  cancelled: () => boolean = () => false
): Promise<ObjectIdInspection> {
  const budget = inspectionBudget();
  const metadata = new Map<string, (typeof files)[number]>();
  for (const file of files) {
    const pause = budget();
    if (pause) await pause;
    if (cancelled()) break;
    if (path.basename(file.path).toLowerCase() !== 'metainfo.yaml') continue;
    const absolute = path.resolve(file.path);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (!metadata.has(key)) metadata.set(key, file);
  }
  const result: ObjectIdInspection = {
    completed: !cancelled(),
    metadataFiles: metadata.size,
    checkedFiles: 0,
    findings: []
  };
  const ids = new Map<string, RepositoryFinding[]>();
  for (const file of metadata.values()) {
    const pause = budget();
    if (pause) await pause;
    if (cancelled()) {
      result.completed = false;
      break;
    }
    try {
      if (file.code === '' && file.size > 0)
        throw new Error('Содержимое метаданных не было прочитано индексатором.');
      const source = file.code ?? (await fs.promises.readFile(file.path, 'utf8'));
      type YamlNode = { start: number; end: number; kind: string; value: unknown };
      const stack: { start: number; children: YamlNode[] }[] = [];
      const locations: { owner: unknown; field: YamlNode }[] = [];
      const document = yaml.load(source, {
        listener(event, state) {
          if (event === 'open') {
            stack.push({ start: state.position, children: [] });
          } else {
            const node = stack.pop();
            const parent = stack[stack.length - 1];
            if (state.kind === 'mapping') {
              for (let index = 0; index < node.children.length; index += 2) {
                const key = node.children[index];
                if (key.kind === 'scalar' && key.value === 'ObjectId')
                  locations.push({ owner: state.result, field: key });
              }
            }
            parent?.children.push({
              start: node.start,
              end: state.position,
              kind: state.kind,
              value: state.result
            });
          }
        }
      }) as { ObjectId?: unknown };
      const field = locations.find((location) => location.owner === document)?.field;
      if (
        document !== undefined &&
        document !== null &&
        (typeof document !== 'object' || Array.isArray(document))
      )
        throw new Error('Корень metainfo.yaml должен быть объектом.');
      const id = document?.ObjectId;
      if (id !== undefined && id !== null && typeof id !== 'string')
        throw new Error('ObjectId должен быть строкой.');
      result.checkedFiles++;
      if (typeof id !== 'string' || !id.trim()) continue;
      const finding: RepositoryFinding = {
        code: 'duplicate-object-id',
        severity: 'error',
        path: file.path,
        objectId: id,
        message: ''
      };
      if (field) {
        const start =
          field.start + (source.slice(field.start, field.end).match(/^\s*/)?.[0].length ?? 0);
        finding.line = source.slice(0, start).split('\n').length - 1;
        finding.column = start - source.lastIndexOf('\n', start - 1) - 1;
        finding.length = field.end - start;
      }
      ids.set(id, [...(ids.get(id) ?? []), finding]);
    } catch (error) {
      result.completed = false;
      result.findings.push({
        code: 'object-id-not-checked',
        severity: 'warning',
        path: file.path,
        message: `Не удалось проверить ObjectId: ${error.message}`
      });
    }
  }
  for (const [id, definitions] of ids) {
    if (definitions.length < 2) continue;
    const paths = definitions.map((item) => item.path).sort();
    for (const finding of definitions) {
      finding.relatedPaths = paths;
      finding.message = `ObjectId ${id} повторяется в ${paths.length} определениях:\n${paths.join('\n')}`;
      result.findings.push(finding);
    }
  }
  return result;
}

type NamedDescription = { LocalizationId?: string; EventDescription?: string; Criteria?: unknown };
function entries(document: unknown): NamedDescription[] {
  const value = (document as { EventDescriptions?: unknown })?.EventDescriptions;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('EventDescriptions must be an array');
  return value;
}
const fields = (text: string) =>
  [...new Set([...text.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]))].sort();

/** Structural findings only. Runtime selection and coverage belong to the real SDK replay. */
export async function inspectRepositoryStructure(
  rulePaths: readonly string[],
  testFiles: readonly { path: string; code?: string; size?: number }[],
  cancelled: () => boolean = () => false,
  taxonomy?: Record<string,unknown>
): Promise<RepositoryFinding[]> {
  const canonical = (file: string) =>
    process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  const budget = inspectionBudget();
  const indexedMetadata = new Map<string, (typeof testFiles)[number]>();
  for (const file of testFiles) {
    const pause = budget();
    if (pause) await pause;
    if (cancelled()) return [];
    if (!/^(metainfo|i18n_(ru|en))\.yaml$/i.test(path.basename(file.path))) continue;
    const key = canonical(file.path);
    if (!indexedMetadata.has(key)) indexedMetadata.set(key, file);
  }
  const readMetadata = async (file: string): Promise<string> => {
    const indexed = indexedMetadata.get(canonical(file));
    // Empty code with a nonzero size marks a file the index did not retain.
    if (typeof indexed?.code === 'string' && !(indexed.code === '' && indexed.size > 0))
      return indexed.code;
    return fs.promises.readFile(file, 'utf8');
  };
  const findings: RepositoryFinding[] = [];
  const add = (
    code: string,
    file: string,
    message: string,
    severity: RepositoryFinding['severity'] = 'error',
    localizationId?: string
  ) => findings.push({ code, severity, path: file, message, localizationId });
  for (const rule of rulePaths) {
    const pause = budget();
    if (pause) await pause;
    if (cancelled()) break;
    const directory = path.dirname(rule);
    // Description-only objects must not acquire invented EventDescriptions or
    // mandatory translation files merely to detect a known template marker.
    if (/\.flt$/i.test(rule)) {
      for (const language of ['ru','en']) {
        const file = path.join(directory, 'i18n', `i18n_${language}.yaml`);
        if (!fs.existsSync(file)) continue;
        try {
          const document = yaml.load(await readMetadata(file)) as {Description?: unknown};
          if (isUnfilledLocalizationText(document?.Description)) add('localization-template-placeholder', file,
            'В описании локализации осталась незаполненная заглушка из шаблона.', 'error');
        } catch (error) { add('invalid-localization-yaml', file, error.message); }
      }
      continue;
    }
    const metaPath = path.join(directory, 'metainfo.yaml');
    const descriptions = new Map<string, NamedDescription>();
    try {
      if (!fs.existsSync(metaPath)) {
        add('missing-metainfo', rule, 'Отсутствует metainfo.yaml.', 'warning');
        continue;
      }
      for (const entry of entries(yaml.load(await readMetadata(metaPath)))) {
        if (!entry || typeof entry.LocalizationId !== 'string' || !entry.LocalizationId) {
          add('invalid-localization-id', metaPath, 'В критерии отсутствует LocalizationId.');
          continue;
        }
        if (descriptions.has(entry.LocalizationId))
          add(
            'duplicate-localization-id',
            metaPath,
            'Повторный LocalizationId в критериях.',
            'error',
            entry.LocalizationId
          );
        descriptions.set(entry.LocalizationId, entry);
        if (entry.Criteria === undefined || entry.Criteria === null || entry.Criteria === '')
          add(
            'missing-criteria',
            metaPath,
            'Не задан критерий локализации.',
            'error',
            entry.LocalizationId
          );
      }
      const languages = new Map<string, Map<string, string>>();
      for (const language of ['ru', 'en']) {
        const file = path.join(directory, 'i18n', `i18n_${language}.yaml`);
        const texts = new Map<string, string>();
        languages.set(language, texts);
        if (!fs.existsSync(file)) {
          add('missing-language', file, `Отсутствует файл ${language.toUpperCase()}.`, 'warning');
          continue;
        }
        const document = yaml.load(await readMetadata(file));
        if (isUnfilledLocalizationText((document as {Description?: unknown})?.Description))
          add('localization-template-placeholder', file, 'В описании локализации осталась незаполненная заглушка из шаблона.');
        for (const entry of entries(document)) {
          if (!entry || typeof entry.LocalizationId !== 'string') {
            add('invalid-localization-id', file, 'В тексте отсутствует LocalizationId.');
            continue;
          }
          if (texts.has(entry.LocalizationId))
            add(
              'duplicate-localization-text',
              file,
              'Повторный текст для LocalizationId.',
              'error',
              entry.LocalizationId
            );
          if (typeof entry.EventDescription !== 'string' || !entry.EventDescription.trim())
            add(
              'missing-localization-text',
              file,
              'Пустой EventDescription.',
              'error',
              entry.LocalizationId
            );
          else {
            texts.set(entry.LocalizationId,entry.EventDescription);
            const unknownFields=taxonomy?fields(entry.EventDescription).filter(field=>
              /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(field)&&!Object.prototype.hasOwnProperty.call(taxonomy,field)):[];
            if(unknownFields.length)findings.push({
              code:'localization-unknown-field',severity:'error',path:file,language,localizationId:entry.LocalizationId,
              message:'В таксономии отсутствуют поля подстановки.',unknownFields
            });
          }
          if (isUnfilledLocalizationText(entry.EventDescription))
            add('localization-template-placeholder', file, 'В тексте события осталась незаполненная заглушка из шаблона.', 'error', entry.LocalizationId);
          if (!descriptions.has(entry.LocalizationId))
            add(
              'orphan-localization-text',
              file,
              'Для текста нет критерия в metainfo.',
              'warning',
              entry.LocalizationId
            );
        }
        for (const id of descriptions.keys())
          if (!texts.has(id))
            add(
              'missing-localization-text',
              file,
              `Для критерия нет текста ${language.toUpperCase()}.`,
              'error',
              id
            );
      }
      for (const id of descriptions.keys()) {
        const ru = languages.get('ru').get(id),
          en = languages.get('en').get(id);
        if(!ru||!en)continue;
        const ruFields=new Set(fields(ru)),enFields=new Set(fields(en));
        const ruOnly=[...ruFields].filter(field=>!enFields.has(field));
        const enOnly=[...enFields].filter(field=>!ruFields.has(field));
        if(ruOnly.length||enOnly.length)findings.push({
          code:'placeholder-language-difference',severity:'warning',path:metaPath,localizationId:id,
          message:'Наборы подстановок RU/EN различаются.',placeholderDifference:{ruOnly,enOnly}
        });
      }
    } catch (error) {
      add('invalid-localization-yaml', metaPath, error.message);
    }
  }
  for (const file of testFiles) {
    const pause = budget();
    if (pause) await pause;
    if (cancelled()) break;
    try {
      if (/[/\\]norm_\d+\.js$/i.test(file.path)) {
        const event = JSON.parse(file.code ?? (await fs.promises.readFile(file.path, 'utf8')));
        if (!event || typeof event !== 'object' || Array.isArray(event))
          throw new Error('Ожидается JSON-объект.');
      } else if (/\.(sc|tc)$/i.test(file.path)) {
        const source = file.code ?? (await fs.promises.readFile(file.path, 'utf8'));
        if (/\.tc$/i.test(file.path) && /,\s*}\s*$/.test(source)) {
          // A single final object comma is accepted by the SIEM SDK 28 integration runner.
          // Keep this a visible portability warning. Do not repair or rewrite the file.
          const candidate = source.replace(/,(?=\s*}\s*$)/, '');
          const parsed = new TestScenario(candidate).directives;
          const ending = parsed[parsed.length - 1];
          if (ending?.kind === 'expectation' && ending.jsonStart !== undefined &&
              ending.jsonEnd === candidate.trimEnd().length &&
              /[^{}\s,]\s*,\s*}\s*$/.test(source)) {
            add('nonstandard-test-json', file.path,
              'Лишняя запятая в конце объекта expect. Совместимость зависит от SDK, автозамена недоступна.', 'warning');
            continue;
          }
        }
        if (/\.tc$/i.test(file.path) && TestScenario.inputOnly(source)) {
          add('test-without-expectation', file.path, 'Нет активной проверки expect.', 'warning');
        }
        const scenario = new TestScenario(source);
        for (const directive of scenario.directives)
          if (directive.jsonStart !== undefined)
            JSON.parse(source.slice(directive.jsonStart, directive.jsonEnd));
      }
    } catch (error) {
      add('invalid-test-syntax', file.path, error.message);
    }
  }
  return findings;
}
