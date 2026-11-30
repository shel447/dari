import type {Type} from '@local/dari-core';
import {DIALECTS, type ModelDialect} from './dialect.ts';

/** Binding inputs shared by every template of one plan. */
export interface BindingContext {
  dialect: ModelDialect;
  /** DARI constants by parameter index */
  constants: Map<number, unknown>;
  /** Call parameters by index */
  parameters: unknown[];
  parameterTypes: Map<number, Type>;
}

/** One branch of a protocol-level `UNION ALL`; the outer template carries the marker. */
export interface UnionBranch {
  sql: string;
  bindings: unknown[];
}

// Quoted text, backtick identifiers and comments never hold bindings.
const SKIP = String.raw`'(?:''|[^'])*'|"(?:""|[^"])*"|` + '`(?:``|[^`])*`' + String.raw`|--[^\n]*|\/\*[\s\S]*?\*\/`;
// SQLite renders `?n` handles, PostgreSQL `$n`, the protocol adds `:__dari_n`; UQL adds bare `?`.
const TOKENS = SKIP + String.raw`|[?$](\d+)|:__dari_(\d+)`;
const POSITIONAL_TOKENS = TOKENS + String.raw`|\?`;

/**
 * Rewrite one model template into SQL bound for its dialect, appending values to `bindings`.
 *
 * - SQLite and PostgreSQL templates only carry handles and protocol parameters; handles may repeat
 * - UQL templates carry bare `?` whose values come from `allocated` in text order, interleaved with
 *   `:__dari_n` parameters; numbered handles are rejected because their order relative to bare `?`
 *   is undefined
 *
 * `allocated` is the occurrence-ordered binding array of the page template; a count template must
 * present the same placeholders in the same order as a prefix of the page template.
 */
export function bindTemplate(template: string, allocated: readonly unknown[], context: BindingContext, bindings: unknown[]): string {
  const {dialect, constants, parameters, parameterTypes} = context;
  const positional = DIALECTS[dialect].positionalBindings;
  const positions = new Map<string, number>();
  let occurrences = 0;
  return template.replace(new RegExp(positional ? POSITIONAL_TOKENS : TOKENS, 'g'), (token, constant, parameter) => {
    if (constant === undefined && parameter === undefined) {
      // Quoted text, identifiers and comments reach here as whole tokens; only a lone `?` binds.
      if (token !== '?') return token;
      if (occurrences >= allocated.length) throw Error('Model transform contradicts published UQL bindings');
      bindings.push(allocated[occurrences++]);
      return '?';
    }
    // `:__dari_n` stays legal under UQL; only numbered handles (`?n`, `$n`) have no defined order there.
    if (positional && constant !== undefined) throw Error('UQL templates must not use numbered placeholder handles');
    const position = positions.get(token);
    if (dialect === 'Postgres' && position !== undefined) return '$' + position;
    const index = Number(parameter);
    // Model-bound values are loosely typed: an Option arrives as {tag: 'Some'|'None', value}.
    const value: any = constant !== undefined ? allocated[Number(constant) - 1] : constants.has(index) ? constants.get(index) : parameters[index];
    if (value === undefined) throw Error('Missing model binding');
    let type = parameterTypes.get(index);
    if (type?.kind === 'option') type = type.inner;
    const unwrapped = value?.tag === 'None' ? null : value?.tag === 'Some' ? value.value : value;
    const encoded = parameter !== undefined && unwrapped !== null && type?.codec ? type.codec.encode(unwrapped) : unwrapped;
    bindings.push(dialect === 'Postgres' && typeof unwrapped === 'boolean' && type?.name === 'Bool' ? unwrapped : encoded);
    positions.set(token, bindings.length);
    return dialect === 'Postgres' ? '$' + bindings.length : '?';
  });
}

const UNION_MARKER = '__dari_union_branches__';
const SENTINEL = '\u0000dari_union_branches\u0000';

/** Splice bound branches into the outer template; `bindSql` binds one template into the shared array. */
export function joinUnionBranches(template: string, branches: readonly UnionBranch[], bindSql: (sql: string, allocated: readonly unknown[]) => string, dialect: ModelDialect): string {
  const joined = branches.map(branch => bindSql(branch.sql, branch.bindings)).join(' UNION ALL ');
  if (dialect !== 'Uql') return template.replace(UNION_MARKER, () => joined);
  // The UQL outer template owns no values: scan it so a stray placeholder fails instead of leaking.
  return bindSql(template.replace(UNION_MARKER, () => SENTINEL), []).replace(SENTINEL, () => joined);
}
