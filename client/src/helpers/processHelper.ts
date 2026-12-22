import * as vscode from 'vscode';
import * as child_process from 'child_process';
import * as iconv from 'iconv-lite';

import { EncodingType } from '../models/configuration';
import { Log } from '../extension';

export interface ExecutionProcessOptions {
  encoding?: EncodingType;
  outputChannel?: Pick<vscode.OutputChannel, 'append'>;
  cancellationToken?: vscode.CancellationToken;
  cwd?: string;
  /**
   * Дополнительные переменные окружения для дочернего процесса. Наследуются поверх `process.env`
   * без мутации глобального окружения расширения.
   */
  env?: Record<string, string>;
  /** Finite UTF-8 protocol input; never interpolated into a command or logged. */
  stdinText?: string;
  /** Optional bound for finite protocols whose output is retained in memory. */
  maxOutputBytes?: number;
  /**
   * Stop the process tree after this many milliseconds and fail with a clear message. Only for
   * operations with a known bound (version probes, single unit tests); long builds stay cancellable.
   */
  timeoutMs?: number;
  /**
   * Проверяет выполнимость команды (например, отсутствия нужного модуля в директориях PATH).
   * Если команда не выполнима, будет прошено исключение.
   */
  checkCommandBeforeExecution?: boolean;
}

export class ExecutionResult {
  output: string;
  /** Set when the process was stopped by `timeoutMs`. */
  timedOut?: boolean;
  exitCode: number;
  isInterrupted = false;
}

export class ProcessHelper {
  private static readonly running = new Set<() => void>();

  public static stopAll(): void {
    for (const stop of [...ProcessHelper.running]) stop();
  }
  /**
   * Позволяет собрать сложную команду в виде запускаемого модуля и списка параметров *без экранирования*
   * @param command базовая команда для запуска процесса
   * @param args список параметров, которые не надо экранировать
   * @param encoding кодировка вывода от команды
   * @returns строковый вывод запускаемого процесса
   */
  public static readProcessArgsOutputSync(
    command: string,
    args: string[],
    encoding: BufferEncoding
  ): string {
    const argsString = command + ' ' + args.join(' ');
    const childProcess = child_process.spawnSync(argsString, {
      shell: true,
      cwd: process.cwd(),
      env: process.env,
      stdio: 'pipe',
      encoding
    });

    if (childProcess.status != 0) {
      return childProcess.stdout;
    }

    return childProcess.stdout;
  }

  /**
   * Синхронно выполняет команду с параметрами без интерпретации оболочкой, поэтому пробелы в пути
   * до исполняемого файла безопасны.
   * @param command путь к исполняемому файлу
   * @param args список параметров
   * @param encoding кодировка вывода команды
   * @returns объединённый вывод stdout и stderr
   */
  public static executeSync(
    command: string,
    args: string[],
    encoding: BufferEncoding = 'utf8'
  ): string {
    const childProcess = child_process.spawnSync(command, args, {
      stdio: 'pipe',
      encoding
    });

    if (childProcess.error) {
      throw childProcess.error;
    }

    return `${childProcess.stdout ?? ''}${childProcess.stderr ?? ''}`;
  }

  /**
   * Выполняет команду с параметрами асинхронно
   * @param command команда/путь к исполняемому файлу для выполнения
   * @param params параметры команды
   * @param options дополнительные настройки
   * @returns возвращает результат выполнения команды по ее окончанию
   */
  public static async execute(
    command: string,
    params: string[],
    options: ExecutionProcessOptions = {}
  ): Promise<ExecutionResult> {
    if (options.maxOutputBytes !== undefined && (!Number.isSafeInteger(options.maxOutputBytes) || options.maxOutputBytes < 1))
      throw new Error('Process output limit must be a positive safe integer');
    const executionResult = new ExecutionResult();
    executionResult.output = '';
    executionResult.exitCode = -1;
    if (options.cancellationToken?.isCancellationRequested) {
      executionResult.isInterrupted = true;
      return executionResult;
    }
    return new Promise(function (resolve, reject) {
      let child: child_process.ChildProcessWithoutNullStreams;
      let cancellation: vscode.Disposable | undefined;
      let settled = false;
      let failure: Error | undefined;
      let stopRequested = false;
      let closed = false;
      const stdoutDecoder = iconv.getDecoder(options.encoding ?? 'utf-8');
      const stderrDecoder = iconv.getDecoder(options.encoding ?? 'utf-8');
      let outputBytes = 0;
      const append = (text: string | undefined) => {
        if (text === undefined || text.length === 0) return;
        if (options.maxOutputBytes !== undefined) {
          if (failure) return;
          outputBytes += Buffer.byteLength(text,'utf8');
          if (outputBytes > options.maxOutputBytes) {fail(new Error('Process output exceeded its finite protocol limit'));return;}
        }
        executionResult.output += text;
        try { options.outputChannel?.append(text); } catch (error) { fail(error as Error); }
      };
      const fail = (error: Error) => {
        if (settled) return;
        failure ??= error;
        if (!child) { settled = true; cancellation?.dispose(); reject(failure); return; }
        // Even a stream/spawn error is not proof that descendants stopped writing.
        if (!closed) stopChild();
      };
      const stopChild = () => {
        if (settled || closed || stopRequested) return;
        stopRequested = true;
        // Close, not kill(), marks completion: child workers may still write outputs.
        if (process.platform === 'win32' && child.pid) {
          const killer = child_process.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          });
          killer.once('error', () => child.kill());
          killer.once('close', (code) => {
            if (code !== 0) child.kill();
          });
        } else {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            child.kill();
          }
          // A tool that ignores SIGTERM would otherwise keep the operation (and its lock) forever.
          const escalate = setTimeout(() => {
            if (closed) return;
            try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
          }, 5000);
          escalate.unref?.();
        }
      };
      const cancel = () => {
        if (settled || executionResult.isInterrupted) return;
        executionResult.isInterrupted = true;
        stopChild();
      };

      // Вывод выполняемой команды для локализации ошибки.
      Log?.info(`${command} ${params.join(' ')}`);

      try {
        child = child_process.spawn(command, params, {
          cwd: options.cwd,
          env: { ...process.env, ...options.env },
          windowsHide: true,
          detached: process.platform !== 'win32'
        });
      } catch (error) {
        fail(error as Error);
        return;
      }
      ProcessHelper.running.add(cancel);
      child.once('error', fail);
      child.stdout.on('data', (data: Buffer) => { try { append(stdoutDecoder.write(data)); } catch (error) { fail(error as Error); } });
      child.stderr.on('data', (data: Buffer) => { try { append(stderrDecoder.write(data)); } catch (error) { fail(error as Error); } });
      child.stdout.once('error', (error) => {
        fail(error);
      });
      child.stderr.once('error', (error) => {
        fail(error);
      });
      if (options.stdinText !== undefined) child.stdin.once('error', error => {
        // Killing a child with a pending finite write can emit EOF/EPIPE on
        // stdin. It is a consequence of the already requested cancellation,
        // not a new failure; an earlier input failure is still preserved.
        if (options.cancellationToken?.isCancellationRequested) cancel();
        if (!executionResult.isInterrupted) fail(error);
      });
      child.once('close', function (code: number) {
        ProcessHelper.running.delete(cancel);
        if (settled) return;
        closed = true;
        cancellation?.dispose();
        try { append(stdoutDecoder.end()); } catch (error) { fail(error as Error); }
        try { append(stderrDecoder.end()); } catch (error) { fail(error as Error); }
        settled = true;
        executionResult.exitCode = code ?? -1;
        if (failure) reject(failure);
        else resolve(executionResult);
      });
      cancellation = options.cancellationToken?.onCancellationRequested(cancel);
      if (options.cancellationToken?.isCancellationRequested) cancel();
      if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
        const timer = setTimeout(() => {
          if (settled || closed) return;
          executionResult.timedOut = true;
          const seconds = Math.round(options.timeoutMs / 1000);
          fail(new Error(vscode.env.language.startsWith('ru')
            ? `Процесс ${command} не завершился за ${seconds} с и был остановлен`
            : `Process ${command} did not finish in ${seconds} s and was stopped`));
        }, options.timeoutMs);
        timer.unref?.();
        child.once('close', () => clearTimeout(timer));
      }
      if (options.stdinText !== undefined && !executionResult.isInterrupted) {
        try { child.stdin.end(options.stdinText, 'utf8'); } catch (error) { fail(error as Error); }
      } else if (options.stdinText === undefined) {
        // SDK tools take no input: an open stdin pipe could keep one waiting forever.
        child.stdin?.once('error', () => { /* EPIPE from an already exited child */ });
        try { child.stdin?.end(); } catch { /* the child may already be gone */ }
      }
    });
  }

  public static executeWithArgsWithRealtimeEmmiterOutput(
    command: string,
    params: string[],
    emmiter: vscode.EventEmitter<string>
  ): Promise<string> {
    return new Promise(function (resolve, reject) {
      // Записываем в лог выполнения строку запуска
      emmiter.fire(`\n\nXP :: Run command: ${command} ${params.join(' ')}\n`);

      let child;
      try {
        child = child_process.spawn(command, params);
      } catch (error) {
        reject(error.message);
        return;
      }

      let output = '';

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', function (data) {
        output += data.toString();
        emmiter.fire(data.toString());
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('error', function (data) {
        emmiter.fire(data.toString());
        output += data.toString();
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', function (data) {
        emmiter.fire(data.toString());
        output += data.toString();
      });

      child.on('close', function () {
        resolve(output);
      });
    });
  }

}
