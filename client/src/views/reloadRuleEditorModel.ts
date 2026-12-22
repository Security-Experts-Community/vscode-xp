import * as fs from 'fs';
import * as path from 'path';
import { RuleBaseItem } from '../models/content/ruleBaseItem';
import { Localization } from '../models/content/localization';
import { MetaInfo } from '../models/metaInfo/metaInfo';
import { Macros } from '../models/content/macros';
import { FileSystemHelper } from '../helpers/fileSystemHelper';

/** Reload backing files without editor factories that may autosave a rule. */
export async function reloadRuleEditorModel(
  rule: RuleBaseItem,
  localizations = false
): Promise<void> {
  const directory = rule.getDirectoryPath();
  if (!directory || !fs.existsSync(directory)) return;
  if (fs.existsSync(rule.getFilePath()))
    await rule.setRuleCode(await FileSystemHelper.readContentFile(rule.getFilePath()), false);
  if (fs.existsSync(path.join(directory, MetaInfo.METAINFO_FILENAME)))
    rule.setMetaInfo(await MetaInfo.fromFile(directory));
  // Macro names are localized in Filter.Name, not in i18n Description files.
  if (rule instanceof Macros) return;
  rule.setRuDescription(await Localization.parseRuDescription(directory));
  rule.setEnDescription(await Localization.parseEnDescription(directory));
  if (localizations)
    rule.setLocalizationTemplates(await Localization.parseFromDirectory(directory));
}
