import { resolve as pathResolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 一条已绑定的 UQL 查询：`?` 为纯位置占位符，`bindings` 按出现顺序展开。 */
export interface UqlQuery {
  sql: string;
  bindings: unknown[];
}

/** 一页远端结果；`total` 是与分页查询同一快照内的精确行数。 */
export interface UqlPage {
  rows: Record<string, unknown>[];
  total?: number;
}

/**
 * UQL 远端执行端口。实现由集成方提供，本仓库只定义契约。
 *
 * 引擎必须支持模型渲染出的 UQL 函数、窗口函数和纯位置绑定；`read` 在宿主执行线程上同步返回，
 * 异步引擎须像 PostgreSQL 执行器那样在 worker 中等待。行数不得超过已证明的上界，宿主会复核。
 */
export interface UqlExecutor {
  /** 在同一只读快照内执行分页查询；给出 `count` 时同时执行精确计数 */
  read(page: UqlQuery, count?: UqlQuery): UqlPage;
  /** 释放连接与线程；可被重复调用 */
  close(): Promise<void>;
}

/**
 * `dari.uqlExecutor` 指向的模块须导出的工厂。每次执行（每次 `createIntegration`）调用一次，
 * 返回的执行器在该次执行结束后被 `close()`；需要长连接的引擎由工厂自行复用连接池。
 */
export type OpenUqlExecutor = (options: { model?: string }) => UqlExecutor | Promise<UqlExecutor>;

/** 复核外部执行器的返回值：错误指明执行器，而不是让 core 归咎于模型。 */
export function validateUqlPage(page: unknown, counted: boolean): UqlPage {
  if (!page || !Array.isArray((page as UqlPage).rows)) throw new Error('UQL executor must return {rows: Array}');
  const total = (page as UqlPage).total;
  if (counted && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)) {
    throw new Error('UQL executor must return a non-negative safe integer total for a count query');
  }
  return {rows: (page as UqlPage).rows, total};
}

function assertExecutor(value: unknown): UqlExecutor {
  if (!value || typeof value !== 'object') throw new Error('openUqlExecutor must return a UqlExecutor');
  const executor = value as Partial<UqlExecutor>;
  if (typeof executor.read !== 'function' || typeof executor.close !== 'function') {
    throw new Error('UqlExecutor must provide read() and close()');
  }
  return executor as UqlExecutor;
}

/** 按模块路径加载执行器；路径为空时返回 undefined，由调用方决定是否允许。 */
export async function loadUqlExecutor(path: string | undefined, options: { model?: string } = {}): Promise<UqlExecutor | undefined> {
  if (!path) return undefined;
  const module: Record<string, unknown> = await import(pathToFileURL(pathResolve(path)).href);
  if (typeof module.openUqlExecutor !== 'function') throw new Error('UQL executor module must export openUqlExecutor(options)');
  return assertExecutor(await (module.openUqlExecutor as OpenUqlExecutor)(options));
}
