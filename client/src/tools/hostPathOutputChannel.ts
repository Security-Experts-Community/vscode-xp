import type * as vscode from 'vscode';

import { PathMapper } from './pathMapper';

type AppendOnlyChannel = Pick<vscode.OutputChannel, 'append'>;

/**
 * Канал вывода, который показывает пользователю хостовые пути вместо путей внутри контейнера.
 * Вывод буферизуется построчно, чтобы путь, разорванный между порциями данных, всё равно был
 * заменён. Остаток без перевода строки выводится в {@link flush}.
 */
export class HostPathOutputChannel implements AppendOnlyChannel {
  private pending = '';

  constructor(
    private readonly target: AppendOnlyChannel,
    private readonly pathMapper: PathMapper
  ) {}

  public append(value: string): void {
    this.pending += value;

    const lastNewLineIndex = this.pending.lastIndexOf('\n');
    if (lastNewLineIndex === -1) {
      return;
    }

    this.target.append(this.pathMapper.mapTextToHost(this.pending.slice(0, lastNewLineIndex + 1)));
    this.pending = this.pending.slice(lastNewLineIndex + 1);
  }

  public flush(): void {
    if (this.pending) {
      this.target.append(this.pathMapper.mapTextToHost(this.pending));
      this.pending = '';
    }
  }
}
