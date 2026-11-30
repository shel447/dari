import {availableParallelism} from 'node:os';
import {ExecutionPool} from './execution-pool.ts';
import {PluginWorker} from './plugin-worker.ts';
import {readDariSource} from './source-file.ts';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath,pathToFileURL} from 'node:url';
import type {PluginConfig} from './config.ts';
import type {Knowledge} from './knowledge.ts';
import type {AttachmentsService,ToolDefinition,ToolExec} from './host.ts';
import type {TimeContext} from './time-context.ts';
import {DIALECTS,resolveDialect,type RemoteOptions} from './dialect.ts';


export function createDariTools(options:{config:PluginConfig['dari'];knowledge:Knowledge;timeContext:TimeContext;attachments?:()=>AttachmentsService|undefined}){
 const workers=new Map<string,{child:ChildProcessWithoutNullStreams;request:(value:unknown)=>Promise<any>}>();
 const contexts=new Map<string,{now:string;epochMillis:number;timeZone:string|null}>();
 let closed=false;
 const c=options.config??{};
 const postgresEnv=c.postgresEnv;
 const dialect=resolveDialect({dialect:c.dialect,postgres:!!postgresEnv});
 const remote:RemoteOptions={postgresEnv,dialect,uqlExecutor:c.uqlExecutor};
 // 只有读本地文件的方言需要数据文件，由 service 以 --database 打开。
 const needsDataFile=DIALECTS[dialect].localFile;
 function worker(database:string,model:string){
  const workerKey=JSON.stringify([database,model,options.config]);
  let w=workers.get(workerKey);if(w)return w;
  if(closed)throw Error('DARI tools disposed');
  // 默认把宿主插件自身作为 service 入口：同一个 bundle 用 DARI_SERVICE 区分角色。
  const self=fileURLToPath(new URL('./index.mjs',import.meta.url));
  const service=c.service??self;
  if(postgresEnv&&!process.env[postgresEnv])throw Error('Missing PostgreSQL connection environment variable '+postgresEnv);
  const argsDatabase=needsDataFile?['--database',database]:[];
  const settings=JSON.stringify({model,...remote});
  const args=c.service
   ?[service,'--integration',c.integration??self,'--options',settings,...argsDatabase]
   :[service,'--options',settings,...argsDatabase];
  const env=c.service?process.env:{...process.env,DARI_SERVICE:'1'};
  const child=spawn(process.execPath,args,{stdio:['pipe','pipe','pipe'],detached:true,env});
  let stderr='',sequence=0;const pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const stop=()=>{if(child.pid)try{process.kill(-child.pid,'SIGTERM');}catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')throw e;}};
  const fail=(error:Error)=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(error);}pending.clear();workers.delete(workerKey);};
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-6000);});
  child.stdin.on('error',fail);child.on('error',fail);child.on('exit',code=>fail(Error('DARI service exited '+code+': '+stderr)));
  createInterface({input:child.stdout}).on('line',line=>{try{const v=JSON.parse(line),p=pending.get(v.id);if(!p)return;pending.delete(v.id);clearTimeout(p.timer);if(v.error)p.reject(Error(v.error));else p.resolve(v.result);}catch(e){fail(e instanceof Error?e:Error(String(e)));stop();}});
  w={child,request:(value:any)=>new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{fail(Error('DARI request timed out'));stop();},65000);pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({...value,id})+'\n');})};
  workers.set(workerKey,w);return w;
 }
 const models=new Map<string,PluginWorker>();
 function modelRequest(entry:ReturnType<Knowledge['ensureWorkspace']>,request:unknown,signal?:AbortSignal){
  if(!entry.settings.model)throw Error('DARI requires a model');
  if(options.config?.service)return worker(entry.settings.dataFile??'',entry.settings.model).request(request);
  signal?.throwIfAborted();
  if(closed)throw Error('DARI tools disposed');
  const key=JSON.stringify([entry.modelHash,dialect]);
  let model=models.get(key);
  if(!model){
   if(models.size>=2){
    const idle=[...models.values()].find(candidate=>candidate.idle);
    if(!idle)throw Error('DARI model workers are busy');
    idle.close();
   }
   model=new PluginWorker(entry.settings.model,remote,()=>{
    if(models.get(key)===model)models.delete(key);
   });
  }
  models.delete(key);
  models.set(key,model);
  return model.request(request,signal);
 }
 const maxConcurrentExecutions=options.config?.maxConcurrentExecutions??
  (postgresEnv?8:Math.min(4,availableParallelism()));
 if(!Number.isSafeInteger(maxConcurrentExecutions)||maxConcurrentExecutions<1||maxConcurrentExecutions>100)
  throw Error('DARI maxConcurrentExecutions must be between 1 and 100');
 const execution=new ExecutionPool(maxConcurrentExecutions,
  onClose=>new PluginWorker('',remote,onClose,true));
 const submitQueues=new Map<string,Promise<unknown>>();
 let pendingSubmits=0;
 function submit(env:ReturnType<typeof environment>,request:{source:string;method:string},signal?:AbortSignal){
  if(options.config?.service)return worker(env.entry.settings.dataFile??'',env.entry.settings.model).request(request);
  signal?.throwIfAborted();
  if(closed||pendingSubmits>=maxConcurrentExecutions+32)throw Error('DARI submit queue is unavailable');
  pendingSubmits++;
  const previous=submitQueues.get(env.key);
  const task=(previous?.catch(()=>{})??Promise.resolve()).then(async()=>{
   signal?.throwIfAborted();
   const proofs=await modelRequest(env.entry,{method:'prepare',source:request.source},signal);
   signal?.throwIfAborted();
   if(closed)throw Error('DARI tools disposed');
   return execution.request({...request,proofs,model:env.entry.settings.model,database:needsDataFile?env.entry.settings.dataFile:undefined},signal);
  }).finally(()=>{
   pendingSubmits--;
   if(submitQueues.get(env.key)===task)submitQueues.delete(env.key);
  });
  submitQueues.set(env.key,task);
  return task;
 }
 const output={schema:{type:'object',additionalProperties:true},render:(_args:unknown,value:any)=>[{type:'text',text:value.text}]};
 const source=(root:string,raw:unknown)=>readDariSource(root,raw,'DARI').text;
 function environment(exec:ToolExec){
  exec.signal?.throwIfAborted();const entry=options.knowledge.ensureWorkspace(exec);
  const session=exec.agent?.session;if(!session?.id)throw Error('DARI requires a session');
  const key=JSON.stringify([entry.root,session.id]);
  let context=contexts.get(key);
  if(!context){const epochMillis=Date.now(),zone=options.timeContext.zones.get(session);context={epochMillis,now:new Date(epochMillis).toISOString(),timeZone:zone?.kind==='resolved'?zone.timeZone:null};if(contexts.size>=128)contexts.delete(contexts.keys().next().value!);contexts.set(key,context);}
  return {entry,key,context};
 }
 const pathUsage='Pass the path of an existing .dari file inside the workspace in src_path. Relative and absolute paths are accepted. Example: { "src_path": "/path/of/source.dari" }.';
 const pathParameters={type:'object' as const,properties:{src_path:{type:'string' as const,description:pathUsage}},required:['src_path'],additionalProperties:false};
 const tools:ToolDefinition[]=[...(['check','resolve'] as const).map(method=>({
  name:'dari_'+(method==='resolve'?'submit':method),description:pathUsage+' '+(method==='check'?'Check the complete .dari file without reading business rows. Uses external model type proof for query_remote! and internal proof for query!/tree!.':'Check and execute a .dari file, publish its artifacts and deliver the unique Answer as a visible conversation message. Do not repeat the delivered Answer. The tool receipt includes displayed chart/table/value data for analysis. If delivery is unavailable, forward the returned Answer verbatim; add observations separately.'),
  parameters:pathParameters,output,
  async execute(args:{src_path:string},exec:ToolExec){
   if(Object.keys(args).some(k=>k!=='src_path'))throw Error('Only src_path is accepted');
   exec.signal?.throwIfAborted();
   if(method==='check'){
    const entry=options.knowledge.ensureWorkspace(exec);
    const result=await modelRequest(entry,{method,source:source(entry.root,args.src_path)},exec.signal);
    exec.signal?.throwIfAborted();
    return {text:'Succeed\n-------\n'+result.types.map((t:any)=>'- '+t.name+': '+t.type).join('\n')+(result.warnings?'\n\n'+result.warnings:'')};
   }
   const env=environment(exec);
   if(!env.entry.settings.dataFile&&needsDataFile)throw Error('DARI requires the workspace dataFile');
   if(env.entry.settings.requireRunApproval)throw Error('DARI execution is unavailable when requireRunApproval is enabled');
   const request={method,source:source(env.entry.root,args.src_path),context:env.context,contextContractId:'dari-context/v2'};
   const result=await submit(env,request,exec.signal);
   exec.signal?.throwIfAborted();
   if(typeof result.dataDocument!=='string'||typeof result.deliveryId!=='string')throw Error('DARI service must provide deliveryId and dataDocument');
   const links=new Map<string,string>(),fileUrls=new Map<string,string>(),artifacts=result.artifacts as Record<string,string>;
   const publish=async(name:string,content:string)=>{const attachments=options.attachments?.();if(!attachments)throw Error('Attachments service unavailable');const file=await attachments.saveFile({name,data:Buffer.from(content)});const path=attachments.fileHostPath(file);if(!path)throw Error('Attachment has no displayable path');fileUrls.set(name,pathToFileURL(path).href);links.set(name,encodeURI(path).replaceAll('(','%28').replaceAll(')','%29').replaceAll('#','%23').replaceAll('?','%3F'));};
   for(const [name,content]of Object.entries(artifacts))if(name.endsWith('.svg'))await publish(name,content);
   for(const [name,content]of Object.entries(artifacts))if(name.endsWith('.html')){let html=content;for(const [file,url]of links)html=html.replaceAll('src="'+file+'"','src="'+url.replaceAll('&','&amp;').replaceAll('"','&quot;')+'"');await publish(name,html);}
   let answer=result.answer as string;for(const [file,url]of links)answer=answer.replaceAll(']('+file+')',']('+url+')');
   const agent=exec.agent as {inject?:(message:unknown)=>void}|undefined;
   if(typeof agent?.inject!=='function')return {text:'Answer delivery unavailable; forward the following Markdown verbatim:\n\n'+answer};
   const deliveryId=result.deliveryId;
   await publish(deliveryId+'-data.md',result.dataDocument);
   await publish(deliveryId+'-answer.md',answer);
   const messageId=deliveryId;agent.inject({id:messageId,role:'user',source:{kind:'push-to-user',label:'dari',href:fileUrls.get(deliveryId+'-answer.md')!},content:[{type:'text',text:'Answer delivered: '+deliveryId}]});
   return {text:'Succeed\n-------\n- answer message: '+messageId+'\nThe Answer is delivered; do not repeat it. Use the following displayed data for observations; HTML/SVG reading is unnecessary.\n\n'+result.dataDocument};
  }
 })),{
  name:'dari_renew_context',description:pathUsage+' Start a fresh context time snapshot for this session. Subsequent dari_submit reads current data with the fresh snapshot.',parameters:pathParameters,output,
  async execute(args:{src_path:string},exec){const env=environment(exec);source(env.entry.root,args.src_path);contexts.delete(env.key);return {text:'Succeed\n-------\nContext renewed'};}
 }];
 return {tools,async infoContracts(points:any[],exec:ToolExec){
  exec.signal?.throwIfAborted();const entry=options.knowledge.ensureWorkspace(exec);
  const result=await modelRequest(entry,{method:'inspect',input:points},exec.signal);exec.signal?.throwIfAborted();return result;
 },dispose(){closed=true;for(const model of models.values())model.close();execution.close();for(const {child}of workers.values()){child.stdin.end();const timer=setTimeout(()=>{if(child.pid)try{process.kill(-child.pid,'SIGTERM');}catch{}},2000);timer.unref();child.once('exit',()=>clearTimeout(timer));}workers.clear();contexts.clear();}};
}
