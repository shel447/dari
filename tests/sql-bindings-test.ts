import assert from 'node:assert/strict';
import type {Type} from '@local/dari-core';
import {bindTemplate, joinUnionBranches, type BindingContext} from '../packages/dari-model/src/sql-bindings.ts';
import {validateUqlPage} from '../packages/dari-model/src/uql-executor.ts';

type Run = (template: string, allocated?: unknown[], context?: Partial<BindingContext>) => {sql: string; bindings: unknown[]};
const run = (context: Partial<BindingContext>): Run => (template, allocated = [], overrides = {}) => {
  const bindings: unknown[] = [];
  const sql = bindTemplate(template, allocated, {dialect: 'Sqlite', constants: new Map(), parameters: [], parameterTypes: new Map(), ...context, ...overrides}, bindings);
  return {sql, bindings};
};
const option = (inner: Type): Type => ({kind: 'option', inner} as Type);

// SQLite：`?n` 句柄按出现顺序展开为位置参数，重复引用重复出现。
{
  const r = run({dialect: 'Sqlite'})('a = ?1 AND b = ?1 AND c = ?2', ['x', 'y']);
  assert.deepEqual(r, {sql: 'a = ? AND b = ? AND c = ?', bindings: ['x', 'x', 'y']});
}
// 协议参数 `:__dari_n` 从 constants 或 parameters 取值，并按声明类型编码、解包 Option。
{
  const codec = {operations: [], encode: (v: unknown) => `enc(${v})`, decode: (v: unknown) => v} as unknown as Type['codec'];
  const string: Type = {kind: 'scalar', name: 'String', codec};
  const r = run({dialect: 'Sqlite'})('k = :__dari_3 AND p = :__dari_0 AND q = :__dari_1 AND n = :__dari_2', [], {
    constants: new Map([[3, 'c']]), parameters: ['p', {tag: 'Some', value: 'q'}, {tag: 'None'}],
    parameterTypes: new Map([[0, string], [1, option(string)], [2, option(string)]]),
  });
  assert.deepEqual(r, {sql: 'k = ? AND p = ? AND q = ? AND n = ?', bindings: ['c', 'enc(p)', 'enc(q)', null]});
  assert.throws(() => run({dialect: 'Sqlite'})('k = :__dari_5'), /Missing model binding/);
  assert.throws(() => run({dialect: 'Sqlite'})('a = ?3', ['x']), /Missing model binding/);
}
// PostgreSQL：复用 `$n` 编号，布尔参数保持原值。
{
  const bool: Type = {kind: 'scalar', name: 'Bool'};
  const r = run({dialect: 'Postgres'})('a = ?1 OR b = ?1 OR c = :__dari_0', ['x'], {parameters: [true], parameterTypes: new Map([[0, bool]])});
  assert.deepEqual(r, {sql: 'a = $1 OR b = $1 OR c = $2', bindings: ['x', true]});
}
// UQL：裸 `?` 按文本顺序消费出现序数组，并与 `:__dari_n` 记号交错绑定。
{
  const uql = run({dialect: 'Uql'});
  assert.deepEqual(uql('x = ? AND y = :__dari_0 AND z = ?', ['A', 'B'], {parameters: ['P']}),
    {sql: 'x = ? AND y = ? AND z = ?', bindings: ['A', 'P', 'B']});
  // 字面量与注释里的 `?` 不是占位符，也不计入绑定数。
  assert.deepEqual(uql("WHERE n <> 'why? it''s?' /* ? */ AND a = ? -- really?\n", ['A']),
    {sql: "WHERE n <> 'why? it''s?' /* ? */ AND a = ? -- really?\n", bindings: ['A']});
  assert.deepEqual(uql('`why?` = ?', ['A']), {sql: '`why?` = ?', bindings: ['A']});
  // 出现序数组耗尽即拒绝；编号句柄在 UQL 下没有定义顺序，直接拒绝。
  assert.throws(() => uql('a = ? AND b = ?', ['A']), /contradicts published UQL bindings/);
  assert.throws(() => uql('a = ?1', ['A']), /must not use numbered placeholder handles/);
  assert.throws(() => uql('a = $1', ['A']), /must not use numbered placeholder handles/);
}
// union_all：外层模板经同一扫描器，UQL 下残留占位符被拒绝而不是漏绑。
{
  // 每次调用在结果后标注本次新增的绑定数，用来观察外层模板是否经过扫描。
  const bindSql = (dialect: BindingContext['dialect']) => {
    const bindings: unknown[] = [];
    return (sql: string, allocated: unknown[]) => {
      const before = bindings.length;
      return bindTemplate(sql, allocated, {dialect, constants: new Map(), parameters: [], parameterTypes: new Map()}, bindings) + ' /* +' + (bindings.length - before) + ' */';
    };
  };
  const branches = [{sql: 'SELECT ?', bindings: ['A']}, {sql: 'SELECT ?', bindings: ['B']}];
  const outer = 'SELECT * FROM (__dari_union_branches__) AS u ORDER BY 1 LIMIT 5';
  assert.equal(joinUnionBranches(outer, branches, bindSql('Uql'), 'Uql'), 'SELECT * FROM (SELECT ? /* +1 */ UNION ALL SELECT ? /* +1 */) AS u ORDER BY 1 LIMIT 5 /* +0 */');
  assert.equal(joinUnionBranches('SELECT * FROM (__dari_union_branches__) AS u WHERE x = ?1', [{sql: 'SELECT ?1', bindings: ['A']}], bindSql('Sqlite'), 'Sqlite'),
    'SELECT * FROM (SELECT ? /* +1 */) AS u WHERE x = ?1');
  assert.throws(() => joinUnionBranches('SELECT * FROM (__dari_union_branches__) AS u WHERE x = ?', branches, bindSql('Uql'), 'Uql'), /contradicts published UQL bindings/);
}
console.log('SQL 绑定：编号句柄、协议参数、PostgreSQL 复用、UQL 位置绑定与 union 外层扫描');

// 外部执行器的返回值在边界复核，错误指明执行器。
{
  assert.deepEqual(validateUqlPage({rows: [{a: 1}], total: 3}, true), {rows: [{a: 1}], total: 3});
  assert.deepEqual(validateUqlPage({rows: []}, false), {rows: [], total: undefined});
  assert.throws(() => validateUqlPage({rows: 'no'}, false), /UQL executor must return \{rows: Array\}/);
  assert.throws(() => validateUqlPage({rows: []}, true), /non-negative safe integer total/);
  assert.throws(() => validateUqlPage({rows: [], total: -1}, true), /non-negative safe integer total/);
  assert.throws(() => validateUqlPage({rows: [], total: 1.5}, true), /non-negative safe integer total/);
}
console.log('UQL 执行器返回值：rows 与 total 的边界复核');
