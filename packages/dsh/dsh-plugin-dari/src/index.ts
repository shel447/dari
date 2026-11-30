// Workspace-scoped ontology: domain summary, fixed knowledge cards and DARI analysis.
// Vocabulary assistance and standalone help manuals complement model facts.

export { createProjector } from '@local/dari-model';
export type { JsonValue, ProjectRule, Projector } from '@local/dari-model';
export { buildOption, CHART_WIDTH, plotHeight } from '@local/dari-model';
export { renderEchartsSvg } from '@local/dari-model';
export { renderMarkdown } from '@local/dari-model';

import { parentPort, workerData } from 'node:worker_threads';
import { createServiceHandler, runService } from '@local/dari/service';
import { createIntegration } from '@local/dari-model';
import { createKnowledge } from '@local/dari-model';
import type { RemoteOptions } from '@local/dari-model';
import { installWorkMethods } from './work-methods.ts';
import { createTimeContext } from '@local/dari-model';
import { guidedTools } from './guided-tools.ts';
import { createTools } from './tools.ts';
import { createVaRuntime } from './va.ts';
import { installVocabularyHelper } from './va-helper.ts';
import type { LogFn, PluginContext } from '@local/dari-model';
import type { PluginConfig } from '@local/dari-model';

export const inject = ['tools', 'systemPrompt'];

export function apply(ctx: PluginContext, config: PluginConfig = {}): void {
  const log: LogFn = (message) => {
    try {
      const logger = ctx.logger;
      if (logger?.info) logger.info(message);
      else console.error(message);
    } catch {
      console.error(message);
    }
  };

  const knowledge = createKnowledge({ ctx, log, config });
  ctx.effect(() => knowledge.dispose);
  if (config.vocabularyHelper === true) {
    installVocabularyHelper({ ctx, knowledge, log, config });
    return;
  }

  installWorkMethods(ctx);

  const timeContext = createTimeContext({ ctx, log });
  timeContext.install();

  const va = createVaRuntime({ ctx, log, config });

  const definitions = createTools({ knowledge, va, timeContext, log, config, attachments:()=>ctx.get('attachments'), approval:()=>ctx.get('approval'), filePolicy:()=>ctx.get('sandboxPolicy') });
  ctx.effect(() => definitions.dispose);
  for (const definition of guidedTools(definitions, knowledge, definitions.infoContracts)) {
    const dispose = ctx.tools.register(definition);
    if (typeof dispose === 'function') ctx.effect(() => dispose);
  }

}

// Finite host capabilities consumed by the isolated DARI service.
export {dariHost} from '@local/dari-model';

export {createIntegration} from '@local/dari-model';

// 同一个 bundle 既是 DSH 插件，也是它拉起的 DARI service；由环境变量区分角色。
if (process.env.DARI_SERVICE === '1') {
  // 先清掉标记：--integration 若指向本文件，导入时不能再次进入 service 模式。
  delete process.env.DARI_SERVICE;
  const argv = process.argv.slice(2);
  const custom = argv.includes('--integration');
  await runService(argv, custom ? undefined : async (flags) => {
    const options = JSON.parse(flags.options ?? '{}') as { model?: string } & RemoteOptions;
    return createIntegration({ model: options.model, database: flags.database, postgresEnv: options.postgresEnv, dialect: options.dialect, uqlExecutor: options.uqlExecutor });
  });
}

if (parentPort && workerData?.dariModelWorker === true) {
  const port = parentPort;
  const integration = await createIntegration({
    model: workerData.model,
    postgresEnv: workerData.postgresEnv,
    dialect: workerData.dialect,
    checkOnly: true,
  });
  const handle = createServiceHandler(integration);
  port.on('message', async ({id, request}) => {
    try {
      if (request.method !== 'check' && request.method !== 'inspect' && request.method !== 'prepare') throw Error('Invalid model worker method');
      if (request.method === 'prepare') {
        integration.bridge.startProofs();
        try {
          await createServiceHandler(integration)({...request, method: 'check'});
          port.postMessage({id, result: integration.bridge.proofs()});
        } finally {
          integration.bridge.resetProofs();
        }
      } else {
        port.postMessage({id, result: await handle(request)});
      }
    } catch (error) {
      port.postMessage({id, error: error instanceof Error ? error.message : String(error)});
    }
  });
}

if (parentPort && workerData?.dariExecutionWorker === true) {
  const port = parentPort;
  port.on('message', async ({request}) => {
    try {
      const integration = await createIntegration({
        proofs: request.proofs,
        database: request.database,
        model: request.model,
        postgresEnv: workerData.postgresEnv,
        dialect: workerData.dialect,
        uqlExecutor: workerData.uqlExecutor,
      });
      try {
        const result = await createServiceHandler(integration)(request);
        await integration.close();
        port.postMessage({result});
      } catch (error) {
        await integration.close();
        throw error;
      }
    } catch (error) {
      port.postMessage({error: error instanceof Error ? error.message : String(error)});
    }
  });
}
