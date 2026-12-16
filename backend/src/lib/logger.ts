import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';

/**
 * Logger estruturado do backend.
 * - Console: linha legível (`hora NÍVEL mensagem {contexto}`).
 * - Arquivo: JSON por linha em LOG_DIR/backend-AAAA-MM-DD.log (um arquivo por dia).
 * - Campos sensíveis (tokens, senhas, CPF...) são mascarados antes de sair.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogContext = Record<string, unknown>;

const levelWeight: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const isTest = Boolean(process.env['VITEST']);
const minLevel: LogLevel = parseLevel(process.env['LOG_LEVEL']) ?? (isTest ? 'error' : 'info');
const logDir = process.env['LOG_DIR'] || 'logs';
// Na Vercel o disco é somente leitura: lá os logs vão só para o console (painel da Vercel).
const fileEnabled = !isTest && !process.env['VERCEL'] && process.env['LOG_TO_FILE'] !== 'false';

const SENSITIVE_KEY =
  /(authorization|token|secret|password|senha|private_?key|api_?key|cpf|cnpj|identification|signature|cookie)/i;

function parseLevel(value: string | undefined): LogLevel | undefined {
  return value && value in levelWeight ? (value as LogLevel) : undefined;
}

function redact(value: unknown, depth = 0): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (Array.isArray(value)) {
    return depth > 5 ? '[…]' : value.map((item) => redact(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    if (depth > 5) return '[…]';
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        SENSITIVE_KEY.test(key) ? '[REDACTED]' : redact(inner, depth + 1),
      ]),
    );
  }
  return value;
}

let stream: WriteStream | undefined;
let streamDay = '';

function fileStream(day: string): WriteStream | undefined {
  if (!fileEnabled) return undefined;
  if (stream && streamDay === day) return stream;
  try {
    mkdirSync(logDir, { recursive: true });
    stream?.end();
    stream = createWriteStream(join(logDir, `backend-${day}.log`), { flags: 'a' });
    stream.on('error', () => {
      stream = undefined; // disco cheio / sem permissão: segue só no console
    });
    streamDay = day;
    return stream;
  } catch {
    return undefined;
  }
}

function write(level: LogLevel, message: string, context: LogContext): void {
  if (levelWeight[level] < levelWeight[minLevel]) return;

  const time = new Date().toISOString();
  const safe = redact(context) as LogContext;
  const entry = { time, level, msg: message, ...safe };

  fileStream(time.slice(0, 10))?.write(`${JSON.stringify(entry)}\n`);

  const extra = Object.keys(safe).length > 0 ? ` ${JSON.stringify(safe)}` : '';
  const line = `${time} ${level.toUpperCase().padEnd(5)} ${message}${extra}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  /** Logger que inclui `bindings` em todas as linhas (ex.: requestId, módulo). */
  child(bindings: LogContext): Logger;
}

function createLogger(bindings: LogContext = {}): Logger {
  const log = (level: LogLevel) => (message: string, context: LogContext = {}) =>
    write(level, message, { ...bindings, ...context });
  return {
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    child: (more) => createLogger({ ...bindings, ...more }),
  };
}

export const logger = createLogger();
