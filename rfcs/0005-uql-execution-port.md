# RFC 0005 · UQL 远端执行接口

状态：已实施（hh9527/dari#16）

## 目标

让 DARI 可以选择 UQL 方言：模型按 UQL 渲染 SQL，DARI 按纯位置 `?` 绑定参数，并通过导出的执行接口交给集成方实现执行。本仓库不提供 OneQuery 引擎的具体实现。

## 背景

`openModel` 与 `createIntegration` 只接受 `Sqlite` 与 `Postgres`，方言由是否配置 PostgreSQL 连接串推导；模型侧的 UQL 渲染器未接入类型化协议，`dari_submit` 无法表达 UQL。模型侧的接入由 lab-ontology 的 RFC 0011 完成。

## 设计

- **方言能力表**：`DIALECTS`（`dialect.ts`）为每个方言登记配置拼写、是否读取本地数据文件、要求的连接、绑定形态与是否经外部执行器读取。`resolveDialect` 是唯一解析点：缺省沿用连接推导，显式声明必须与连接一致。调用方读能力、不比对方言名；`RemoteOptions` 是插件传给 service 与 worker 的远端设置，也是 `--options` 的字段
- **执行契约**：`UqlExecutor` 是导出的同步契约（`read(page, count?)` 返回 `{rows, total?}`，`close()` 释放资源），形状对齐 `openPostgres` 的返回值，异步引擎由集成方在 worker 中等待。`validateUqlPage` 在边界复核外部执行器的返回值，错误指明执行器
- **执行器加载属于集成**：`createIntegration` 接受执行器实例 `uql` 或模块路径 `uqlExecutor`，由 `loadUqlExecutor` 按路径加载并复核模块契约。DSH 的 service、CLI、LSP 与进程内 worker 都只传路径，执行器在集成内统一打开与释放
- **资源所有权**：模型桥、执行器与 PostgreSQL 连接由 `openBackends` 顺序打开，任一步失败都释放已打开的资源；UQL 方言缺少执行器、或执行器配给其他方言时在打开模型前拒绝
- **绑定是纯函数**：`sql-bindings.ts` 的 `bindTemplate` 统一绑定三种模板形态（编号句柄、`:__dari_<index>` 参数、UQL 裸 `?`），`joinUnionBranches` 拼接 `union_all` 并在 UQL 下扫描外层模板。UQL 下编号句柄被拒绝；`total_sql` 的占位符序列须是分页模板的前缀（模型协议以去掉最终选择的同一计划构造计数查询）
- 插件配置 `dari.dialect` 与 `dari.uqlExecutor` 沿 worker 与 service 传递；只有读本地文件的方言要求工作区 `dataFile`；执行 worker 经请求携带模型路径，执行器工厂在所有路径拿到相同的 `options.model`

## 改动清单

| 文件 | 改动 |
| --- | --- |
| packages/dari-model/src/dialect.ts | `DIALECTS` 能力表、`resolveDialect`、`RemoteOptions` |
| packages/dari-model/src/uql-executor.ts | `UqlExecutor` 契约、`loadUqlExecutor`、`validateUqlPage` |
| packages/dari-model/src/sql-bindings.ts | `bindTemplate`、`joinUnionBranches` |
| packages/dari-model/src/telora-model.ts | `bind()` 只做计划解包与 union 拼接 |
| packages/dari-model/src/dari-integration.ts | `IntegrationOptions`、`openBackends`、UQL 执行分支与返回值复核 |
| packages/dari-model/src/dari-tools.ts、plugin-worker.ts、config.ts | 配置入口与 `RemoteOptions` 传参 |
| packages/dsh/dsh-plugin-dari/src/index.ts | service 与 worker 入口只传模块路径 |
| tests/sql-bindings-test.ts | 三种模板形态、字面量与注释、union 外层扫描、执行器返回值 |
| tests/uql-dialect-test.ts | 方言解析与执行器模块契约 |
| tests/uql-integration.ts、tests/uql-reference-executor.ts、tests/fixtures/uql | IC 模型上 UQL 与 SQLite 方言对照，含模块路径加载 |
| docs/INTEGRATION.md | 能力表、契约、配置与验证说明 |

## 验收

- `npm run typecheck`、`npm test` 通过，插件包 `tsc --noEmit` 通过
- `node tests/uql-integration.ts <ic.wasm> <ic.sqlite>`：夹具中 9 篇两种方言一致，5 篇按期望表在检查期拒绝，执行的 UQL 不含双引号标识符
- 以构建后的插件制品分别走进程内 worker 与 service（`--options` 传模块路径）：proofs 的方言为 UQL，执行经模块加载的执行器完成且结果与 SQLite 方言一致，缺少执行器时两条路径都明确拒绝

## 不在范围

- OneQuery 引擎实现与联调
- UQL 方言下的远端 pivot
- 把 `UqlExecutor` 泛化为覆盖 PostgreSQL 与 SQLite 的统一远端端口，以及 CLI/LSP 的 `--dialect` 选项；见 hh9527/dataseer-ic#2
