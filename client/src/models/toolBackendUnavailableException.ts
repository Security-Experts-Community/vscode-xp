import { XpException } from './xpException';

export class ToolBackendUnavailableException extends XpException {
  public constructor(
    message: string,
    public readonly isContainerUnavailable = false
  ) {
    super(message);
  }
}
