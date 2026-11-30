import {modelErrorText,ModelCheckFailure,type InputOrigin} from '@local/dari-core';
import {sharedTypes,show} from '@local/dari-core';
import {Worker} from 'node:worker_threads';
import {accessSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve as pathResolve} from 'node:path';
import type {ModelCheckPort,IntentType,MemberSymbol,DatasetSymbol,RelationSymbol,ResultColumn,ValueCodec} from '@local/dari-core';
import {MODEL_ABI_VERSION,type EncodedIntent,type ProofReceipt} from '@local/dari-core';
import type {Type} from '@local/dari-core';
import {primaryCodecs} from '@local/dari-core/codecs';
import type {ModelDialect} from './dialect.ts';
import {bindTemplate,joinUnionBranches,type BindingContext} from './sql-bindings.ts';

type WireMember={id:string;symbol:string;kind:'dimension'|'measure';logical:string;storage:string;nullable:boolean}&Partial<import("../../dari-core/src/model.ts").MemberCapabilities>;
type WireDataset={id:string;symbol:string;members:WireMember[]};
type WireTemplate={union_branches?:Pick<WireTemplate,'sql'|'bindings'>[];pivot?:import('../../dari-core/src/model.ts').PivotOptions|null;container:'table'|'option';receipt:ProofReceipt;sql:string;total_sql?:string|null;bindings:any[];columns:(ResultColumn&{logical:string})[];max_rows:number|null};
export async function openModel(artifact:string,dialect:ModelDialect='Sqlite'){
    accessSync(artifact);
    const buffer=new SharedArrayBuffer(8+8*1024*1024),state=new Int32Array(buffer,0,2),bytes=new Uint8Array(buffer,8);
    const worker=new Worker(new URL('./model-worker.mjs',import.meta.url),{execArgv:[],workerData:{buffer,artifact:pathResolve(artifact)}});
    const stats={requests:0,checkMs:[] as number[],contractMs:0};
    let closed=false;const exited=new Promise<void>(resolve=>worker.once('exit',()=>resolve()));
    function request(method:string,input:unknown,origins:InputOrigin[]=[]):any{
        if(closed)throw Error('Model bridge is closed');
        Atomics.store(state,0,0);worker.postMessage({method,input,origins});
        if(Atomics.wait(state,0,0,60000)==='timed-out'){closed=true;void worker.terminate();throw Error('Model ABI request timed out');}
        const response=JSON.parse(new TextDecoder().decode(bytes.subarray(0,Atomics.load(state,1))));
        stats.requests++;
        if(response.error){if(Array.isArray(response.error))throw new ModelCheckFailure(response.error);throw Error(modelErrorText(response.error));}return response.value;
    }
    return buildModelBridge(request, createHash('sha256').update(readFileSync(artifact)).update(dialect).digest('hex'), dialect, stats, async ()=>{
        if(!closed){closed=true;worker.postMessage({close:true});}
        await exited;
    });
}

type RequestModel = (method:string,input:unknown,origins?:InputOrigin[],digest?:string)=>any;
export type ModelProofs = ReturnType<Awaited<ReturnType<typeof buildModelBridge>>['proofs']>;

async function buildModelBridge(request:RequestModel,implementationId:string,dialect:ModelDialect,
    stats={requests:0,checkMs:[] as number[],contractMs:0},close=async()=>{}){
    let templates:Map<string,WireTemplate>|undefined;
    function scalar(name:string):Type{return sharedTypes[name]??{kind:'scalar',name};}
    const types:Record<string,Type>=Object.create(null),businessTypes=new Map<string,Type>(),resolvingMeans=new Set<string>();
    let meanResults:Record<string,{logical:string;storage:string}>;
    let codecs:Record<string,ValueCodec>,presentations:Record<string,Type["presentation"]>,semantics:Record<string,{identity?:string;semantic?:string}>;
    function business(logical:string,physical:string):Type{
        const key=logical+'@'+physical;
        if(resolvingMeans.has(key))throw Error('Cyclic model mean result type '+key);
        const previous=businessTypes.get(key);
        if(previous)return previous;
        const base=scalar(physical);
        const primary=Object.hasOwn(primaryCodecs,logical);
        const codec=primary?primaryCodecs[physical]:codecs[key];
        if(!codec)throw Error('Missing model type codec '+key);
        const metadata=semantics?.[key],shared=metadata?.identity?sharedTypes[metadata.identity]:undefined;
        if(metadata?.identity&&!shared)throw Error('Unknown shared ontology type '+metadata.identity);
        if(shared&&JSON.stringify(shared.codec?.operations)!==JSON.stringify(codec.operations))throw Error('Shared type calculation contract mismatch '+metadata!.identity);
        const type:Type=shared??(primary?{...base,codec}:{kind:'nominal',name:logical,inner:base,codec,semantic:metadata?.semantic??undefined,presentation:presentations?.[key]??undefined});
        const published={...type,modelLogical:logical};
        businessTypes.set(key,published);
        const mean=meanResults?.[key];
        if(mean){resolvingMeans.add(key);try{published.meanResult=business(mean.logical,mean.storage);}finally{resolvingMeans.delete(key);}}
        return published;
    }
    const started=performance.now();
    let contract:{contract_id:string;abi_version:string;datasets:WireDataset[];relations:Omit<RelationSymbol,'kind'>[];types:{name:string;logical:string;storage:string;preferred?:boolean}[];codec_module:string};
    try{
        contract=request('ontology/model',{method:'contract',input:{}});
        if(contract.abi_version!==MODEL_ABI_VERSION)throw Error('Unsupported model proof ABI '+contract.abi_version);
        // Trusted model build output; .dari text is never executed as JavaScript.
        const generated=await import('data:text/javascript;base64,'+Buffer.from(contract.codec_module).toString('base64'));
        codecs=generated.createCodecs(primaryCodecs);presentations=generated.presentations;semantics=generated.semantics;meanResults=generated.meanResults??{};
        if(!presentations||!semantics)throw Error('Model must publish independent semantic and presentation contracts');
        for(const t of contract.types){
            types[t.name]=business(t.logical,t.storage);
            if(t.preferred!==false&&types[t.name].kind==='nominal'&&!Object.hasOwn(sharedTypes,types[t.name].name??''))types[t.name].displayName=t.name;
        }
        const typesByLogical=new Map(Object.values(types).map(type=>[type.modelLogical,type]));
        for(const type of typesByLogical.values()){
            const reference=/^Reference\(([^()]+)\)$/.exec(type.modelLogical??'');
            if(!reference)continue;
            const target=typesByLogical.get(reference[1]);
            type.displayName='Reference('+(target?show(target):reference[1])+')';
        }
    }catch(e){await close();throw e;}
    stats.contractMs=performance.now()-started;
    const datasets:Record<string,DatasetSymbol>=Object.create(null);
    for(const item of contract.datasets){
        const members:Record<string,MemberSymbol>=Object.create(null);
        for(const m of item.members){
            if(Object.hasOwn(members,m.symbol))throw Error('Ambiguous published model member '+item.symbol+'.'+m.symbol);
            const type=business(m.logical,m.storage);
            const capabilities=m.filters===undefined?undefined:{projectable:m.projectable!,groupable:m.groupable!,filters:m.filters,orderable:m.orderable!};
            members[m.symbol]={capabilities,kind:m.kind,id:m.id,symbol:m.symbol,owner:item.id,type:m.nullable?{kind:'option',inner:type}:type};
        }
        if(Object.hasOwn(datasets,item.symbol))throw Error('Ambiguous published Dataset '+item.symbol);
        datasets[item.symbol]={kind:'dataset',id:item.id,symbol:item.symbol,members};
    }
    const model:ModelCheckPort={
        contractId:contract.contract_id,
        implementationId,
        datasets,types,relations:Object.fromEntries(contract.relations.map(r=>[r.symbol,{...r,kind:'relation' as const}])),
        check_type(intent:IntentType,encoded:EncodedIntent){
            const start=performance.now();
            const checked:WireTemplate=request('ontology/model',{method:'transform',input:{intent:encoded.wire,dialect}},encoded.origins.map(o=>({...o,path:['input','intent',...o.path]})),encoded.digest);
            templates?.set(encoded.digest,checked);
            stats.checkMs.push(performance.now()-start);
            const fields:Record<string,Type>=Object.create(null);
            for(const c of checked.columns){const t=business(c.logical,c.type);fields[c.name]=c.nullable?{kind:'option',inner:t}:t;}
            return {element:{kind:'schema',fields},container:checked.container,receipt:checked.receipt,hasTotal:typeof checked.total_sql==='string'&&checked.container==='table',maxRows:checked.pivot?.max_rows??checked.max_rows??undefined,pivot:checked.pivot??undefined,plan:{checked,constants:encoded.constants,parameterTypes:encoded.parameterTypes}};
        }
    };
    function bind(plan:unknown,parameters:unknown[],total=false){
            const {checked,constants,parameterTypes}=plan as {checked:WireTemplate;constants:Map<number,unknown>;parameterTypes:Map<number,Type>};
            const context:BindingContext={dialect,constants,parameters,parameterTypes};
            const bindings:any[]=[];
            const template=total?checked.total_sql:checked.sql;
            if(!template)throw Error('Model transform contradicts published total row count capability');
            const sql=checked.union_branches
                ?joinUnionBranches(template,checked.union_branches,(branchSql,allocated)=>bindTemplate(branchSql,allocated,context,bindings),dialect)
                :bindTemplate(template,checked.bindings,context,bindings);
            return {sql,bindings,columns:checked.columns.map(({logical,...column})=>column),max_rows:checked.pivot?.max_rows??checked.max_rows??undefined,pivot:checked.pivot??undefined};
    }
    return {model,bind,stats,contract,codecs,codecModuleSource:contract.codec_module,
        proofs(){return {contract,implementationId,dialect,templates:[...(templates??[])]};},
        startProofs(){templates=new Map();},
        resetProofs(){templates=undefined;},
        checkWire(intentJson:string):WireTemplate{return request('ontology/model',{method:'transform',input:{intent:JSON.parse(intentJson),dialect}});},
        close};
}


export function replayModel(proofs:ModelProofs){
    const templates=new Map(proofs.templates);
    return buildModelBridge((_method,input:any,_origins,digest)=>{
        if(input.method==='contract')return proofs.contract;
        const template=digest===undefined?undefined:templates.get(digest);
        if(!template)throw Error('Missing checked model template for this intent');
        return template;
    },proofs.implementationId,proofs.dialect);
}
