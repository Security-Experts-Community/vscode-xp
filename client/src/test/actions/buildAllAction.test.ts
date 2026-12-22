import { Configuration } from '../../models/configuration';
import { BuildAllGraphsAndTableListsCommand } from '../../views/contentTree/commands/buildAllGraphsAndTableListsCommand';
import { SiemJOutputParser } from '../../models/siemj/siemJOutputParser';
import { GetSIEMJVersion } from '../../models/siemj/siemjManager';

suite(BuildAllGraphsAndTableListsCommand.name, () => {
  test('Инициализация', async () => {
    const config = Configuration.get();
    const parser = new SiemJOutputParser(config, GetSIEMJVersion(config));
    new BuildAllGraphsAndTableListsCommand(config, parser);
  });
});
