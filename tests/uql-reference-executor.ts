import {DatabaseSync} from 'node:sqlite';
import type {UqlExecutor, UqlPage, UqlQuery} from '../packages/dari-model/src/uql-executor.ts';

/**
 * 测试专用的 UQL 参考执行器：在 SQLite 内执行模型渲染出的 UQL，用于和 SQLite 方言对照。
 * 函数 shim 与语法归一化移植自 lab-ontology 的 scripts/check-uql.mjs，不是 OneQuery 引擎，
 * 不随插件交付。
 */
const day = 86400000;
const text = (value: unknown) => (typeof value === 'string' ? value : String(value));
function date(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(Math.abs(value) > 1e11 ? value : value * 1000);
  const raw = text(value).trim().replace(' ', 'T');
  const normalized = raw.length === 10 ? raw + 'T00:00:00Z' : /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw + 'Z';
  return new Date(normalized);
}
const timestamp = (value: Date) => value.toISOString().slice(0, 19).replace('T', ' ');
// 模型把 DateTimeUtc 存储为带显式偏移的 ISO 毫秒文本；引擎函数的返回值须按该编码交还给宿主。
const isIso = (value: unknown) => /[tT]\d\d:\d\d/.test(text(value));
const clock = (value: Date, input: unknown) => isIso(input) ? value.toISOString() : timestamp(value);
function month(value: Date) {
  const start = new Date(value);
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}
// 以字符串构造正则：Node 的类型剥离器会把含引号的正则字面量误当作除号。
const tokenPattern = new RegExp(String.raw`'(?:''|[^'])*'|` + '`(?:``|[^`])*`|[A-Za-z_]+|\\s+|<=>|.', 'gs');
function normalize(sql: string): string {
  // OneQuery names the column of `count(1)` as `count`; SQLite keeps the expression text.
  sql = sql.replace(/SELECT count\(1\) FROM /g, 'SELECT count(1) AS count FROM ');
  // SQLite TIMESTAMP affinity coerces text to a number. The shims consume UTC text.
  const tokens = sql.match(tokenPattern) ?? [];
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '<=>') {
      tokens[i] = ' IS ';
    }
    if (tokens[i] === 'TIMESTAMP' && tokens[i + 2]?.startsWith("'")) {
      tokens[i] = '';
      tokens[i + 1] = '';
    }
    if (tokens[i] === '(') {
      stack.push(i);
    }
    if (tokens[i] !== ')') {
      continue;
    }
    const open = stack.pop() as number;
    if (tokens[open - 1] === 'CAST' && tokens.slice(i - 4, i).join('') === ' AS TIMESTAMP') {
      tokens[open - 1] = '';
      tokens.splice(i - 4, 4, '', '', '', '');
    }
  }
  return tokens.join('');
}

/** 所有实例执行过的归一化 UQL，供测试检查渲染契约。 */
export const executedStatements: string[] = [];

export function openUqlReferenceExecutor(database: string): UqlExecutor & {statements: string[]} {
  const db = new DatabaseSync(database, {readOnly: true});
  const statements: string[] = [];
  const register = (name: string, implementation: (...args: unknown[]) => unknown) =>
    db.function(name, {varargs: true}, (...args: unknown[]) => (args.includes(null) ? null : implementation(...args)));
  register('mod', (a, b) => Number(a) % Number(b));
  register('concat', (...values) => values.join(''));
  register('char_length', value => Array.from(text(value)).length);
  register('regexp_count', (value, pattern) => [...text(value).matchAll(new RegExp(text(pattern), 'g'))].length);
  register('date_trunc', (unit, value) => {
    const start = text(unit) === 'month' ? month(date(value)) : date(value);
    start.setUTCHours(0, 0, 0, 0);
    return clock(start, value).slice(0, text(value).trim().length === 10 ? 10 : undefined);
  });
  register('timestampadd', (unit, count, value) => {
    if (text(unit) !== 'DAY') throw Error('reference executor supports timestampadd DAY only');
    return clock(new Date(date(value).getTime() + Number(count) * day), value);
  });
  register('timestampdiff', (unit, start, end) => {
    if (text(unit) !== 'SECOND') throw Error('reference executor supports timestampdiff SECOND only');
    return Math.trunc((date(end).getTime() - date(start).getTime()) / 1000);
  });
  register('timestamp_format', (value, format) => {
    const [ymd, hms] = clock(date(value), value).slice(0, 19).replace('T', ' ').split(' ');
    if (format === '%Y-%m-%d') return ymd;
    if (format === '%H:%i:%s') return hms;
    throw Error('reference executor supports timestamp_format %Y-%m-%d and %H:%i:%s only');
  });
  register('time_floor', (value, unit) => {
    if (text(unit) !== 'PT1H') throw Error('reference executor supports time_floor PT1H only');
    return clock(new Date(Math.floor(date(value).getTime() / 3600000) * 3600000), value);
  });
  const run = (query: UqlQuery) => {
    const sql = normalize(query.sql);
    statements.push(sql);
    executedStatements.push(sql);
    const placeholders = sql.match(/\?/g)?.length ?? 0;
    if (placeholders !== query.bindings.length) {
      throw Error(`placeholder count ${placeholders} differs from bindings ${query.bindings.length}: ${sql}`);
    }
    return db.prepare(sql).all(...query.bindings as never[]) as Record<string, unknown>[];
  };
  return {
    statements,
    read(page: UqlQuery, count?: UqlQuery): UqlPage {
      const rows = run(page);
      const total = count ? (run(count)[0]?.total as number | undefined) : undefined;
      return {rows, total: typeof total === 'number' ? total : undefined};
    },
    async close() { db.close(); },
  };
}
