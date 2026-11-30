import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createIntegration} from '../packages/dari-model/src/dari-integration.ts';
import {createServiceHandler} from '../packages/dari/src/service.ts';
import {executedStatements, openUqlReferenceExecutor} from './uql-reference-executor.ts';

// 用法：node tests/uql-integration.ts /path/to/ic.wasm /path/to/ic.sqlite [含 .dari 的目录]
// 同一模型分别以 SQLite 与 UQL 方言打开，UQL 结果由测试内的 SQLite 参考执行器产出。
// 不给目录时对 tests/fixtures/uql 断言：d*.dari 两种方言的 dataDocument 一致，r*.dari 按下表拒绝；
// 给目录时只统计并报告，不匹配的篇目让进程以非零退出。
const [model, database, customDirectory] = process.argv.slice(2);
if (!model || !database) throw Error('Pass the IC model path and an IC SQLite database; optionally a directory of .dari files');
const directory = customDirectory ?? fileURLToPath(new URL('./fixtures/uql/', import.meta.url));
const asserting = customDirectory === undefined;
const expectedRejections: Record<string, RegExp> = {
  'r10-zoned-bucket.dari': /UQL does not define region timezone buckets/,
  'r11-in-subnet.dari': /UQL spec does not define binary text collation/,
  'r12-bucket-week.dari': /UQL buckets support hour, day and month units only/,
  'r13-pivot.dari': /does not support remote pivot/,
  'r14-bucket-quarter.dari': /UQL buckets support hour, day and month units only/,
};
const anchor = '2026-11-25T02:44:00.000Z';
const context = {now: anchor, epochMillis: Date.parse(anchor), timeZone: null};
const request = (source: string) => ({method: 'resolve', source, context, contextContractId: 'dari-context/v2'});
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 160);

const sqlite = await createIntegration({model, database, dialect: 'Sqlite'});
const reference = openUqlReferenceExecutor(database);
// Service、CLI 与 LSP 路径只传模块路径，执行器由 createIntegration 自己加载。
const moduleDirectory = mkdtempSync(join(tmpdir(), 'dari-uql-integration-'));
const executorModule = join(moduleDirectory, 'executor.mjs');
writeFileSync(executorModule, `import {openUqlReferenceExecutor} from ${JSON.stringify(fileURLToPath(new URL('./uql-reference-executor.ts', import.meta.url)))};
export function openUqlExecutor(options) { if (!options.model) throw Error('executor expects the model path'); return openUqlReferenceExecutor(process.env.UQL_DATABASE); }\n`);
const uql = await createIntegration({model, dialect: 'Uql', uqlExecutor: executorModule});
try {
  await assert.rejects(() => createIntegration({model, dialect: 'Uql'}), /requires a remote executor/);
  await assert.rejects(() => createIntegration({model, database, dialect: 'mysql' as never, uql: reference}), /must be one of/);
  await assert.rejects(() => createIntegration({model, database, dialect: 'Sqlite', uqlExecutor: executorModule}), /requires a dialect that reads through an executor/);
  console.log('UQL 方言缺少执行器、拼写非法或执行器配给其他方言时在打开模型前拒绝；模块路径由 createIntegration 加载');

  const runSqlite = createServiceHandler(sqlite), runUql = createServiceHandler(uql);
  const files = readdirSync(directory).filter(name => name.endsWith('.dari')).sort();
  if (!files.length) throw Error('No .dari files found in ' + directory);
  const agreed: string[] = [], rejected: [string, string][] = [], mismatched: [string, string][] = [], skipped: [string, string][] = [];
  for (const file of files) {
    const source = readFileSync(join(directory, file), 'utf8');
    let expected: {dataDocument?: string};
    try { expected = await runSqlite(request(source)); }
    catch (error) { skipped.push([file, message(error)]); continue; }
    try {
      const actual = await runUql(request(source));
      if (actual.dataDocument !== expected.dataDocument) mismatched.push([file, 'dataDocument differs']);
      else agreed.push(file);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const expectedRejection = expectedRejections[file];
      if (asserting && (!expectedRejection || !expectedRejection.test(why))) mismatched.push([file, 'unexpected rejection: ' + message(error)]);
      else rejected.push([file, message(error)]);
    }
  }
  if (asserting) {
    for (const file of Object.keys(expectedRejections)) if (!rejected.some(([name]) => name === file)) mismatched.push([file, 'expected a UQL rejection but it did not happen']);
    for (const [file, why] of skipped) mismatched.push([file, 'SQLite dialect failed: ' + why]);
  }
  console.log(`UQL 与 SQLite 一致 ${agreed.length}，UQL 检查期拒绝 ${rejected.length}，结果不一致 ${mismatched.length}，SQLite 自身失败 ${skipped.length}，共 ${files.length} 篇`);
  for (const [file, why] of rejected) console.log(`  拒绝 ${file}: ${why}`);
  for (const [file, why] of mismatched) console.log(`  不一致 ${file}: ${why}`);
  for (const [file, why] of skipped) console.log(`  跳过 ${file}: ${why}`);
  // 渲染器与协议包装必须全程使用反引号：SQLite 参考执行器会把双引号当标识符吞掉，所以在这里显式检查。
  const leaked = executedStatements.filter(sql => /"[A-Za-z_][A-Za-z0-9_]*"/.test(sql));
  assert.ok(executedStatements.length > 0, 'the reference executor ran no UQL');
  assert.deepEqual(leaked.map(sql => sql.slice(0, 120)), [], 'UQL must not carry double-quoted identifiers');
  console.log(`参考执行器执行了 ${executedStatements.length} 条 UQL，均无双引号标识符`);
  if (mismatched.length) process.exitCode = 1;
} finally {
  await Promise.all([sqlite.close(), uql.close(), reference.close()]);
  rmSync(moduleDirectory, {recursive: true, force: true});
}
