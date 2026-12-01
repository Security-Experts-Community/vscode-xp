import { XpException } from './xpException';

/**
 * Утилиты XP не запустились из-за окружения: нет Docker, контейнера, сопоставления путей или
 * самой утилиты в контейнере. Тип ошибки, а не текст сообщения, определяет, какой диалог
 * показать пользователю, поэтому сообщение можно локализовать.
 */
export class ToolBackendUnavailableException extends XpException {
  public constructor(
    message: string,
    public readonly isContainerUnavailable = false
  ) {
    super(message);
  }
}
