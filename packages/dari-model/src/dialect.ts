/** 远端方言的模型枚举拼写，与模型发布契约 `typed_query::Dialect` 一致。 */
export type ModelDialect = 'Sqlite' | 'Postgres' | 'Uql';

/** 一行方言能力：新增远端后端只加一行，调用方读能力、不比对方言名。 */
export interface DialectCapabilities {
  /** 插件配置 `dari.dialect` 中的拼写，大小写不敏感 */
  config: string;
  /** 远端读取本地数据文件（`database`）而非外部连接 */
  localFile: boolean;
  /** 该方言要求的连接：`postgres` 读取 `postgresEnv`，`none` 不需要连接 */
  connection: 'postgres' | 'none';
  /** 模板以裸 `?` 按出现顺序绑定，否则使用编号句柄 */
  positionalBindings: boolean;
  /** 远端读取经集成方提供的执行器（`uqlExecutor` 模块）完成 */
  remoteExecutor: boolean;
}

export const DIALECTS: Record<ModelDialect, DialectCapabilities> = {
  Sqlite: {config: 'sqlite', localFile: true, connection: 'none', positionalBindings: false, remoteExecutor: false},
  Postgres: {config: 'postgres', localFile: false, connection: 'postgres', positionalBindings: false, remoteExecutor: false},
  Uql: {config: 'uql', localFile: false, connection: 'none', positionalBindings: true, remoteExecutor: true},
};

/** 插件配置 `dari.dialect` 接受的取值 */
export type RemoteDialect = 'sqlite' | 'postgres' | 'uql';

/**
 * 解析远端方言。未声明时沿用连接配置推导：配置了 PostgreSQL 连接为 PostgreSQL，否则为 SQLite。
 * 显式声明优先，且必须与连接配置一致：连接只服务要求它的方言，方言也只接受它要求的连接。
 */
export function resolveDialect(options: { dialect?: unknown; postgres?: boolean }): ModelDialect {
  if (options.dialect === undefined || options.dialect === null || options.dialect === '') {
    return options.postgres ? 'Postgres' : 'Sqlite';
  }
  const declared = typeof options.dialect === 'string' ? options.dialect.toLowerCase() : undefined;
  const entry = declared === undefined ? undefined
    : (Object.entries(DIALECTS) as [ModelDialect, DialectCapabilities][]).find(([, capabilities]) => capabilities.config === declared);
  if (!entry) throw new Error(`Remote dialect must be one of ${Object.values(DIALECTS).map(c => c.config).join(', ')}: ${String(options.dialect)}`);
  const [dialect, capabilities] = entry;
  const postgres = !!options.postgres;
  if (capabilities.connection === 'postgres' && !postgres) throw new Error(`The ${capabilities.config} dialect requires a PostgreSQL connection`);
  if (postgres && capabilities.connection !== 'postgres') throw new Error(`The PostgreSQL connection requires the ${DIALECTS.Postgres.config} dialect`);
  return dialect;
}

/** 插件传给 service 与 worker 的远端设置，也是 `--options` 的字段。 */
export interface RemoteOptions {
  postgresEnv?: string;
  dialect?: ModelDialect;
  /** 导出 `openUqlExecutor` 的模块路径，仅 `Uql` 方言使用 */
  uqlExecutor?: string;
}
