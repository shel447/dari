import {pivotSql} from './sqlite-pivot.ts';
import {DatabaseSync} from 'node:sqlite';
import {registerCalendarFunctions,registerSqliteRegexp} from '@local/dari-core';
import type {ModelCheckPort,ModelExecutionPort,Type} from '@local/dari-core';
import {openPostgres} from './postgres-executor.ts';
import {openModel,replayModel,type ModelProofs} from './telora-model.ts';
import {DIALECTS,resolveDialect,type ModelDialect} from './dialect.ts';
import {loadUqlExecutor,validateUqlPage,type UqlExecutor} from './uql-executor.ts';
import {dariHost} from './dari-host.ts';
import {infoContracts} from './dari-info-contract.ts';
export interface IntegrationOptions {
 model?: string;
 database?: string;
 postgres?: string;
 postgresEnv?: string;
 checkOnly?: boolean;
 proofs?: ModelProofs;
 dialect?: ModelDialect;
 /** 已构造的执行器实例；与 `uqlExecutor` 二选一 */
 uql?: UqlExecutor;
 /** 导出 `openUqlExecutor` 的模块路径，由本函数加载并在关闭时释放 */
 uqlExecutor?: string;
}

type Closer = () => Promise<void>;

/** 打开模型桥与远端执行资源；任一步失败都释放已打开的资源。 */
async function openBackends(options: IntegrationOptions, dialect: ModelDialect, connectionString: string | undefined) {
 const closers: Closer[] = [];
 try {
  const bridge = await (options.proofs ? replayModel(options.proofs) : openModel(options.model!, dialect));
  closers.push(() => bridge.close());
  const uql = DIALECTS[dialect].remoteExecutor
   ? (options.uql ?? await loadUqlExecutor(options.uqlExecutor, {model: options.model || undefined}))
   : undefined;
  if (uql) closers.push(() => uql.close());
  const postgres = connectionString && !options.checkOnly ? openPostgres(connectionString) : undefined;
  if (postgres) closers.push(() => postgres.close());
  return {bridge, uql, postgres, closers};
 } catch (error) {
  await Promise.all(closers.map(close => close()));
  throw error;
 }
}

/** Trusted integration loaded by the independent DARI service/LSP, never by draft source. */
export async function createIntegration(options: IntegrationOptions) {
 if(!options.model&&!options.proofs)throw Error('DARI ontology integration requires model');
 const connectionString=options.postgres??(options.postgresEnv?process.env[options.postgresEnv]:undefined);
 if(options.postgresEnv&&!connectionString)throw Error('Missing PostgreSQL connection environment variable '+options.postgresEnv);
 if(options.database && connectionString)throw Error('Configure one remote database');
 const dialect=resolveDialect({dialect:options.dialect,postgres:!!connectionString});
 const capabilities=DIALECTS[dialect];
 if(!capabilities.remoteExecutor&&(options.uql||options.uqlExecutor))throw Error('uqlExecutor requires a dialect that reads through an executor');
 if(capabilities.remoteExecutor&&!options.uql&&!options.uqlExecutor&&!options.checkOnly)throw Error('The '+dialect+' dialect requires a remote executor');
 if(options.proofs&&options.proofs.dialect!==dialect)throw Error('Execution dialect differs from checked model');
 const {bridge,uql,postgres,closers}=await openBackends(options,dialect,connectionString);
 const checker:ModelCheckPort=bridge.model;
 let db:DatabaseSync|undefined;
 const executor:ModelExecutionPort={contractId:checker.contractId,implementationId:checker.implementationId,execute(plan,parameters,includeTotal){
  const query=bridge.bind(plan,parameters);
  if(uql){
   if(query.pivot)throw Error('Remote pivot is unavailable for the UQL dialect');
   return {...validateUqlPage(uql.read(query,includeTotal?bridge.bind(plan,parameters,true):undefined),!!includeTotal),columns:query.columns,max_rows:query.max_rows};
  }
  if(!postgres&&!options.database)throw Error('Remote IC execution requires a database path');
  if(!postgres&&!db){
   const connection=new DatabaseSync(options.database!,{readOnly:true});
   const functions={registerFunction:connection.function.bind(connection)};
   registerCalendarFunctions(functions);
   registerSqliteRegexp(functions);
   db=connection;
  }
  if(query.pivot){
   const {index,columns,values,max_rows,max_columns}=query.pivot;
   const sql=pivotSql(query.sql,{index,columns,values,maxRows:max_rows,maxColumns:max_columns,rankColumns:query.pivot.rank_columns},
    postgres?'postgres':'sqlite',query.columns.find(column=>column.name===columns)?.type==='String');
   const packed=postgres?postgres.read({...query,sql}).rows:db!.prepare(sql).all(...query.bindings);
   const axes=packed[0];
   if(Number(axes.row_count)>max_rows)throw Error('Pivot index exceeds max_rows ('+max_rows+')');
   if(Number(axes.column_count)>max_columns)throw Error('Pivot columns exceed max_columns ('+max_columns+')');
   if(axes.null_axes||axes.duplicate_coordinates)throw Error('Pivot requires unique coordinates with nonnullable axes');
   return {rows:[],columns:query.columns,max_rows,pivot:packed.filter(row=>row.cells!==null).map(row=>({index:row.pivot_index,cells:JSON.parse(String(row.cells))}))};
  }
  if(postgres){
   const result=postgres.read(query,includeTotal?bridge.bind(plan,parameters,true):undefined);
   return {...result,columns:query.columns,max_rows:query.max_rows};
  }
  const readPage=()=>({rows:db!.prepare(query.sql).all(...query.bindings),columns:query.columns,max_rows:query.max_rows});
  if(!includeTotal)return readPage();
  const count=bridge.bind(plan,parameters,true);
  db!.exec('SAVEPOINT dari_total_rows');
  try{
   const page=readPage();
   const total=db!.prepare(count.sql).get(...count.bindings)?.total;
   return {...page,total:typeof total==='number'?total:undefined};
  }finally{
   db!.exec('RELEASE dari_total_rows');
  }
 }};
 const scalar=(name:string):Type=>({kind:'scalar',name});
 const proofCapture: {startProofs():void; resetProofs():void; proofs():ModelProofs}=bridge;
 return {checker,executor,bridge:proofCapture,options:{host:dariHost,contextContractId:'dari-context/v2',contextType:{kind:'schema',fields:{now:scalar('DateTimeUtc'),epochMillis:scalar('EpochMillis'),timeZone:{kind:'option',inner:scalar('String')}}}},inspect:(points:unknown)=>{
  if(!Array.isArray(points))throw Error('inspect expects a list of knowledge points');return infoContracts(bridge.model,points);
 },close:async()=>{db?.close();await Promise.all(closers.map(close=>close()));}};
}
