import { Guid } from 'guid-typescript';

import { Configuration } from '../configuration';
import { XpException } from '../xpException';

export class Origin {
  contentPrefix: string;
  ru: string;
  en: string;
  id: string;
}

export class UserSettingsManager {
  public static async init(config: Configuration): Promise<void> {
    const configuration = config.getWorkspaceConfiguration();

    // Если id нет, задаем.
    const origin = configuration.get<any>(UserSettingsManager.ORIGIN_NAME);
    if (!origin.id) {
      const newGuid = Guid.create().toString();
      origin.id = newGuid;
      await configuration.update(UserSettingsManager.ORIGIN_NAME, origin, true, false);
    }

    await config.initializeOutputDirectorySetting();
  }

  public static async getCurrentOrigin(config: Configuration): Promise<any> {
    const configuration = config.getWorkspaceConfiguration();
    const origin = configuration.get<Origin>(UserSettingsManager.ORIGIN_NAME);
    const id = origin?.id;

    const contentPrefix = origin?.contentPrefix;
    if (!contentPrefix) {
      throw UserSettingsManager.getParamException('contentPrefix');
    }

    const ru = origin?.ru;
    if (!ru) {
      throw UserSettingsManager.getParamException('ru');
    }

    const en = origin?.en;
    if (!en) {
      throw UserSettingsManager.getParamException('en');
    }

    // Автоматически генерируем id
    if (!id) {
      const newGuid = Guid.create().toString();
      origin.id = newGuid;
      await configuration.update(UserSettingsManager.ORIGIN_NAME, origin, true, false);
    }

    // [
    // 	{
    // 		"Id": "95a1cca9-50b5-4fae-91a2-26aa36648c3c",
    // 		"SystemName": "SEC",
    // 		"Nickname": "SEC",
    // 		"DisplayName": [
    // 			{
    // 				"Locale": "ru",
    // 				"Value": "Security Experts Community"
    // 			},
    // 			{
    // 				"Locale": "en",
    // 				"Value": "Security Experts Community"
    // 			}
    // 		],
    // 		"Revision": 1
    // 	}
    // ]

    return [
      {
        Id: id,
        SystemName: contentPrefix,
        Nickname: contentPrefix,
        DisplayName: [
          {
            Locale: 'ru',
            Value: ru
          },
          {
            Locale: 'en',
            Value: en
          }
        ],
        Revision: 1
      }
    ];
  }

  private static getParamException(paramName: string): XpException {
    return new XpException(
      `Не задан поставщик для экспорта KB-файла. Задайте параметр [${paramName}](command:workbench.action.openSettings?["xpConfig.origin"]) и повторите`
    );
  }

  public static readonly ORIGIN_NAME = 'origin';
}
