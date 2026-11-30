# 集成接口

`dari-core` 定义类型与证明规则；`dari` 组合 CLI、服务和编辑器。集成模块导出 `createIntegration(options)`，可以异步加载模型契约，然后返回检查与执行时使用的端口。

```ts
import type {Integration} from '@local/dari';
export async function createIntegration(options): Promise<Integration> {
    return {
        checker,  // ModelCheckPort
        executor, // ModelExecutionPort
        options: {host, contextType, contextContractId},
        symbols,  // 可选的模型符号源码位置
        inspect,  // 可选的应用知识查询，不属于语言类型规则
        close
    };
}
```

## 模型的两阶段链接

`ModelCheckPort` 发布 contractId、implementationId、types、datasets、relations 以及 `check_type(intent, encoded)`。输入包含类型化意图、稳定步骤身份及一次编码得到的 JSON/摘要/参数类型槽。返回 CheckedIntent：结果元素类型、容器、行数上界、opaque plan 与完整消费凭据。检查器不需要实现 `execute`，不接收运行期输入值，不读取业务行。

`ModelExecutionPort` 发布相同身份与 `execute(plan, parameters)`，对已经证明的计划绑定值并在后端执行，返回 `RemoteResult`：rows、columns 和 max_rows。行使用已发布列类型的 wire 编码，核心统一校验并解码；适配器负责驱动值到该编码的转换。远端 SQL 及其参数化过程留在适配器内部。执行器不需要实现 `check_type`。调用 `resolve(program, database, inputs, {model:executor, context, contextContractId})` 时显式提供执行端口；身份变化、输出列变化、超出上界均拒绝执行，不重新规划。

端口当前为同步接口；集成模块可异步初始化，网络/进程模型可由适配器使用持久工作进程桥接。语言文件不决定模型的位置、协议或技术栈。`ModelPort` 是两个接口的交集，集成方可以用同一个对象同时实现，但引擎分阶段消费。

生成代码、Wasm、RPC、业务知识地址及生产模型源码均属于集成方。模型的 wire 协议到 Type、ValueCodec 和 RemoteResult 的转换也由集成方实现。公共证明契约见 [模型 ABI](MODEL-ABI.md)。

## 数据库

`DatabasePort` 由连接所有者提供 `query(sql, parameters)` 和 `registerFunction(...)`，当前 dialect 为 sqlite。核心生成本地 SQL DAG，不导入 node:sqlite。端口还提供 materialize(name, columns, rows) 与 drop(name)，用于原子导入、清理独立临时表。列类型由已检查 Schema 决定；适配器不能根据样本推断结构。可使用 `@local/dari/sqlite` 的非拥有型适配器包装 DatabaseSync，连接创建、权限、事务与关闭均由调用方负责。

CLI/service 每次执行创建独立的内存 SQLite 工作库。`--database` 为可信 integration 提供 options.database，不作为本地工作库；纯本地程序无需该参数。集成模块按需打开业务数据库，检查与 LSP 不读取业务行。

远端节点每次执行只取数一次。直接进入 tree 的结果不导入 SQLite；本地 query! 引用时按需导入一次，同次执行复用。导入按 codec 编码，并保存已证明排序的隐藏序号；隐藏列不进入用户 Schema 或展示。成功或失败结束时清理临时表。远端每个实际执行阶段须证明最多 500 行，单个展示输入须证明最多 110 行；执行时再核对实际行数。

## 展现与上下文

`HostPort` 注册扩展组件、类型化有限函数、格式化和渲染。核心内置表格与 tree 结构，生产图表实现及 HTML/附件投递由宿主提供。源码中不认识宿主框架。

contextType/contextContractId 由集成方在检查时提供，执行请求提供相同身份和实际 context。没有内置的客户端会话、业务时区或预设字段。

## JSONL 服务

请求包含 `id`、`method` 及参数；响应包含同一 id 和 result，或可读的 error 文本。

- check：source，返回公开绑定类型与 warning
- resolve：source、inputs、context、contextContractId，返回 answer、artifacts、queries、dataDocument、deliveryId
- inspect：input，只有集成方实现此能力时可用

服务按源码、模型契约、模型实现、展现与 context 身份缓存已检查计划。运行时仍校验实际端口身份。`Program` 是包含 codec/端口对象的进程内计划，不承诺可 JSON 序列化。

## 组件悬停契约

LSP 对 `tree!` 的组件名和属性名提供悬停说明，包含用途、类型和必填性；数据引用属性同时显示检查器得到的具体类型。内置组件说明与必填属性校验共享 core 的组件契约。宿主扩展组件可通过 `HostPort.componentContracts` 提供说明；未提供时展示通用的图表 data、nodes、spec 契约，详细配置仍由 `checkFigure` 校验。

内置类型、宿主发布类型、模型类型及其枚举成员统一参与 hover 与补全。Context 是 context! 的选择器命名空间，展示各选择项的返回类型；它不是可构造的值类型。

## PostgreSQL 远端执行

使用支持 PostgreSQL 方言的本体模型。可信集成可传入 `{model, postgresEnv: "DARI_POSTGRES_URL"}`，连接串从指定环境变量读取。DSH 部署 profile 在插件配置的 `dari.postgresEnv` 中指定同一个环境变量。CLI 和 LSP 可通过 `--options` 传入该配置。SQLite 远端使用 `database`，两种连接配置互斥。

`take` 的取数和精确计数共享一个只读 PostgreSQL 快照。本地 `query!` 使用独立的内存 SQLite。可将 `DARI_TEST_POSTGRES` 指向独立的空 PostgreSQL 数据库，运行 `node tests/postgres-integration.ts /path/to/ic.wasm`，用小型夹具和 SQLite 对照执行。

DSH 为每个模型实例顺序处理校验和计划生成。提交按工作区与会话顺序执行，取数和后处理由空闲的执行线程接手。SQLite 来源连接以只读方式打开。插件配置 `dari.maxConcurrentExecutions` 控制同时执行的提交数，取值为 1 至 100。SQLite 默认使用最多 4 个执行线程，并受可用 CPU 数限制。PostgreSQL 默认使用 8 个执行线程，每个活跃提交最多占用一个数据库连接。配置上限时应计入数据源的连接配额和本机资源。

## 远端方言与 UQL 执行接口

方言能力集中在 `DIALECTS` 能力表（`dialect.ts`）：配置拼写、是否读取本地数据文件、要求的连接、绑定形态、是否经外部执行器读取。`resolveDialect({dialect, postgres})` 是唯一解析点：未声明时配置了 PostgreSQL 连接为 `Postgres`，否则为 `Sqlite`；显式声明取 `sqlite`、`postgres` 或 `uql`（大小写不敏感），且必须与连接配置一致。插件配置 `dari.dialect` 与可信集成的 `dialect` 选项使用同一取值，检查与执行使用同一方言，不一致时以 `Execution dialect differs from checked model` 拒绝。

UQL 方言只定义并导出执行契约，引擎实现由集成方提供：

```ts
import type {UqlExecutor} from '@local/dari-model';

const executor: UqlExecutor = {
  // 在同一只读快照内执行分页查询；给出 count 时同时执行精确计数
  read(page, count) { return {rows: engine.query(page.sql, page.bindings), total: count && engine.count(count.sql, count.bindings)}; },
  async close() { engine.disconnect(); },
};
```

- `read` 在宿主执行线程上同步返回；异步引擎像 PostgreSQL 执行器那样在 worker 中等待
- 引擎须支持模型渲染出的 UQL 函数、窗口函数和纯位置 `?` 绑定，并按模型发布的存储编码返回值。宿主复核返回值：`rows` 须为数组，给出计数查询时 `total` 须为非负安全整数，错误指明 `UQL executor`；行数不得超过已证明的上界
- `createIntegration` 接受执行器实例 `uql`，或模块路径 `uqlExecutor`；后者是配置入口，DSH 部署 profile 的 `dari.uqlExecutor`、`dari.service` 的 `--options`、CLI 与 LSP 都以它传递。该模块导出 `openUqlExecutor(options)`，每次执行（每次 `createIntegration`）调用一次，`options.model` 是模型路径；返回值由 `loadUqlExecutor` 复核模块契约。UQL 方言缺少执行器时以 `The Uql dialect requires a remote executor` 拒绝，执行器配给其他方言时以 `uqlExecutor requires a dialect that reads through an executor` 拒绝
- 模型桥、执行器与 PostgreSQL 连接由 `createIntegration` 统一打开，任一步失败都会释放已打开的资源
- UQL 远端不需要工作区 `dataFile`；本地 `query!` 仍使用独立的内存 SQLite
- 模型在 UQL 方言下于检查期拒绝远端 `pivot`、地区时间桶、年／季／周时间桶和二进制文本排序（`in_subnet`），诊断指明原因

模型模板由 `sql-bindings.ts` 的 `bindTemplate` 统一绑定：SQLite 与 PostgreSQL 模板携带编号句柄与 `:__dari_<index>` 参数，UQL 模板另携带裸 `?`，其值按文本顺序取自出现序展开的 `bindings`；UQL 下编号句柄被拒绝，`union_all` 的外层模板同样经过扫描。

可用 IC 模型与 IC 数据运行 `node tests/uql-integration.ts /path/to/ic.wasm /path/to/ic.sqlite`：同一模型分别以 SQLite 与 UQL 方言执行 `tests/fixtures/uql` 的稿件，UQL 由测试内的 SQLite 参考执行器产出，两种方言的 `dataDocument` 必须一致，fail-closed 稿件按期望表拒绝，执行的 UQL 不得含双引号标识符。参考执行器只用于对照，不是引擎实现。
