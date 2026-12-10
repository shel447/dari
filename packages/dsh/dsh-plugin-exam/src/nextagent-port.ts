import type {CandidatePort, PortEvent, PortQuestion, PortSnapshot, PortTimelineEvent} from './port.ts';
import {randomUUID} from 'node:crypto';

// NextAgent 考生驱动。协议细节：<prefix>/api/v1 REST、sessions/:id/stream SSE 事件流、
// pending-inputs/:id/answer 回答待办、runs/:runId/events 分页拉取轨迹。
// 本期只支持 channel.auth.mode: none，不带凭据。

type Run = {dispatchId: string; requestId: string; runId: string};

/** NextAgent 内置工具以大写开头，报告的阶段规则按 DSH 的小写工具名书写。 */
const toolName = (id: unknown) => {
  const name = String(id ?? '');
  return ['Write', 'Edit', 'Read', 'Glob', 'Grep'].includes(name) ? name.toLowerCase() : name;
};

export class NextAgentPort implements CandidatePort {
  private readonly base: string;
  private readonly agentId?: string;
  /** 会话 → 按派发顺序保存的请求坐标。dispatchId 是考官生成的派发号，requestId 是 NextAgent 返回的请求号。 */
  private readonly runs = new Map<string, Run[]>();
  private readonly aborts = new Map<string, AbortController>();
  /** 待办 ID → 已投递的答复，形状与 DSH 的 ask_user_question 回执一致，报告据此定位推进下一问的澄清。 */
  private readonly delivered = new Map<string, {id: string; custom: string}[]>();

  constructor(options: {url: string; agentId?: string}) {
    this.base = options.url.replace(/\/+$/, '');
    this.agentId = options.agentId;
  }

  private headers(extra: Record<string, string> = {}) {
    return {'content-type': 'application/json', accept: 'application/json',
      ...(this.agentId ? {'x-agent-id': this.agentId} : {}), ...extra};
  }

  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(10_000);
    const res = await fetch(this.base + '/api/v1' + path, {
      method, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401) throw new Error('NextAgent 考生要求认证，本期只支持 auth.mode: none');
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    if (!res.ok) throw new Error(`NextAgent ${method} ${path} 失败（HTTP ${res.status}）：${json?.error?.message ?? text.slice(0, 200)}`);
    return json as T;
  }

  async createSession() {
    const created = await this.call<{sessionId: string}>('POST', '/sessions', {});
    this.runs.delete(created.sessionId);
    return {sessionId: created.sessionId, workspace: null};
  }

  /** 该会话最近一次请求；没有派发过时为 undefined。 */
  private latestRun(sessionId: string) {
    return this.runs.get(sessionId)?.at(-1);
  }

  private recordRun(sessionId: string, run: Run) {
    const runs = this.runs.get(sessionId) ?? [];
    // 同一派发号重试时替换原记录，不同派发号追加。
    const index = runs.findIndex(item => item.dispatchId === run.dispatchId);
    if (index >= 0) runs[index] = run; else runs.push(run);
    this.runs.set(sessionId, runs);
  }

  async attachSession(sessionId: string) {
    const {activeRun} = await this.call<{activeRun: {requestId: string; runId: string} | null}>('GET', `/sessions/${sessionId}/active-run`);
    // 接入的会话没有考官派发号，用 NextAgent 的请求号兜底。
    if (activeRun) this.recordRun(sessionId, {dispatchId: activeRun.requestId, requestId: activeRun.requestId, runId: activeRun.runId});
    return {phase: activeRun ? 'running' as const : 'idle' as const, cursor: activeRun ? 1 : -1, workspace: null};
  }

  async snapshot(sessionId: string): Promise<PortSnapshot> {
    const {activeRun} = await this.call<{activeRun: {runId: string} | null}>('GET', `/sessions/${sessionId}/active-run`);
    // 游标只用于状态机判断回合是否开始：-1 表示尚未派发。
    return {running: Boolean(activeRun), cursor: 0};
  }

  async sendPrompt(sessionId: string, requestId: string, text: string) {
    // NextAgent 的幂等键由调用方给定；重试同一问时沿用同一 requestId。
    // 幂等键用考官给的 requestId；摘要接口只认 NextAgent 自己返回的 requestId。
    const accepted = await this.call<{requestId: string; runId: string}>('POST', `/sessions/${sessionId}/requests`, {inputText: text, idempotencyKey: requestId});
    this.recordRun(sessionId, {dispatchId: requestId, requestId: accepted.requestId, runId: accepted.runId});
  }

  subscribe(sessionId: string, sink: (event: PortEvent) => void) {
    const controller = new AbortController();
    this.aborts.set(sessionId, controller);
    let lastSeen = 0;
    let stopped = false;
    const open = async () => {
      while (!stopped && !controller.signal.aborted) {
        try {
          const query = lastSeen ? `?lastSeenSequence=${encodeURIComponent(lastSeen)}` : '';
          const timeout = AbortSignal.timeout(24 * 60 * 60 * 1000);
          const res = await fetch(`${this.base}/api/v1/sessions/${sessionId}/stream${query}`, {
            headers: this.headers({accept: 'text/event-stream'}), signal: AbortSignal.any([controller.signal, timeout]),
          });
          if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
          // 手工解析 SSE：按空行分帧，取 data 行。
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const {value, done} = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, {stream: true});
            let boundary;
            while ((boundary = buffer.indexOf('\n\n')) >= 0) {
              const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
              const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
              if (!data) continue;
              let envelope;
              try { envelope = JSON.parse(data); } catch { continue; }
              // 只有持久化时间线事件可作为服务端回放锚点。
              if (typeof envelope.timelineEventRef === 'string' && envelope.timelineEventRef.trim() &&
                  Number.isSafeInteger(envelope.sequence)) lastSeen = Math.max(lastSeen, envelope.sequence);
              for (const event of this.translate(sessionId, envelope)) sink(event);
            }
          }
        } catch (error) {
          if (stopped || controller.signal.aborted) return;
        }
        if (stopped) return;
        sink({type: 'stream-broken'});
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    };
    void open();
    return () => { stopped = true; controller.abort(); this.aborts.delete(sessionId); };
  }

  /** 把 NextAgent 时间线信封翻译为归一化事件。 */
  private translate(sessionId: string, envelope: any): PortEvent[] {
    const type = envelope.eventType;
    const payload = envelope.payload ?? {};
    if (type === 'USER_INPUT_REQUIRED') {
      if (payload.kind === 'AUTHORIZATION' || payload.kind === 'CONFIRMATION') {
        const source = payload.source ?? {};
        const interaction = payload.interaction?.content ?? {};
        return [{type: 'approval-raised', pendingId: String(payload.pendingInputId),
          toolName: String(source.capabilityId ?? interaction.capabilityName ?? 'unknown'),
          reason: String(interaction.prompt ?? '')}];
      }
      if (payload.kind === 'HUMAN_HANDOFF') {
        // 无法自动应答，按审批呈现并注明原因，交由考官人工处理。
        return [{type: 'approval-raised', pendingId: String(payload.pendingInputId), toolName: 'HUMAN_HANDOFF', reason: '考生请求转交人工处理，无法自动应答'}];
      }
      const raw = payload.interaction?.content?.questions ?? [];
      const questions: PortQuestion[] = raw.map((q: any, index: number) => ({
        id: `q${index}`, text: String(q.prompt ?? ''), options: (q.options ?? []).map((o: any) => String(o.label ?? o.value)), multiSelect: Boolean(q.multiple),
      }));
      return questions.length ? [{type: 'question-raised', pendingId: String(payload.pendingInputId), questions, form: raw}] : [];
    }
    if (type === 'USER_INPUT_RECEIVED' || type === 'USER_INPUT_TIMEOUT' || type === 'USER_INPUT_CANCELED') {
      return [{type: 'pending-cancelled', pendingId: String(payload.pendingInputId)}];
    }
    return [];
  }

  async settle(sessionId: string, _cursor: number, _timeoutMs: number) {
    let run = this.latestRun(sessionId);
    // 进程重启或接入已有会话后没有请求记录：以考生侧的活动请求为准，有则补记，无则已结束。
    if (!run) {
      const {activeRun} = await this.call<{activeRun: {requestId: string; runId: string} | null}>('GET', `/sessions/${sessionId}/active-run`);
      if (!activeRun) return {phase: 'idle' as const, reply: await this.lastReply(sessionId)};
      run = {dispatchId: activeRun.requestId, requestId: activeRun.requestId, runId: activeRun.runId};
      this.recordRun(sessionId, run);
    }
    const detail = await this.call<{status: string; activePendingInputs: {id: string; kind: string; interaction: unknown; source?: unknown}[]; terminalResult?: {content?: string}}>(
      'GET', `/sessions/${sessionId}/requests/${encodeURIComponent(run.requestId)}`);
    if (detail.activePendingInputs?.length) {
      const pending = detail.activePendingInputs.flatMap(input => this.translate(sessionId, {
        eventType: 'USER_INPUT_REQUIRED', payload: {...input, pendingInputId: input.id},
      }));
      return {phase: 'pending' as const, pending};
    }
    if (detail.status === 'COMPLETED' || detail.status === 'FAILED' || detail.status === 'CANCELED' || detail.status === 'SUPERSEDED') {
      return {phase: 'idle' as const, reply: detail.terminalResult?.content ?? ''};
    }
    return {phase: 'running' as const};
  }

  /** 进程重启后取不到派发记录，从会话最近一次请求的终态读取回复。 */
  private async lastReply(sessionId: string) {
    // 没有请求坐标时读会话消息，取最后一条助手文本。
    const page = await this.call<{items: {role?: string; content?: unknown; message?: {role?: string; content?: unknown}}[]}>(
      'GET', `/sessions/${sessionId}/messages?limit=20`);
    const text = (content: unknown) => typeof content === 'string' ? content
      : Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('') : '';
    const items = page.items ?? [];
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index];
      const role = item.role ?? item.message?.role;
      const body = item.content ?? item.message?.content;
      if (role === 'assistant' && text(body)) return text(body);
    }
    return '';
  }

  async answerQuestion(sessionId: string, pendingId: string, answers: Record<string, string>, form?: unknown) {
    // 回答时需要原始表单把文本映射回选项 value。
    const questions = Array.isArray(form) ? form : [];
    const values: string[][] = [];
    const kinds: string[] = [];
    for (const [index, question] of questions.entries()) {
      const text = answers[`q${index}`] ?? '';
      const option = (question.options ?? []).find((o: any) => o.label === text || o.value === text);
      if (option && question.options.length) { values.push([String(option.value)]); kinds.push('OPTION_SELECTION'); }
      else { values.push([text]); kinds.push('TEXT'); }
    }
    const body = values.length ? {answers: values, answerKinds: kinds} : {answers: Object.values(answers).map(text => [text])};
    await this.call('POST', `/sessions/${sessionId}/pending-inputs/${encodeURIComponent(pendingId)}/answer`, body);
    // 记录考官给出的原始答复，供接收事件生成与 DSH 同形的回执。
    this.delivered.set(JSON.stringify([sessionId, pendingId]), Object.entries(answers).map(([id, custom]) => ({id, custom})));
  }

  async answerApproval(sessionId: string, pendingId: string, decision: 'allow' | 'reject') {
    await this.call('POST', `/sessions/${sessionId}/pending-inputs/${encodeURIComponent(pendingId)}/answer`,
      {answers: [[decision === 'allow' ? 'approve' : 'deny']], answerKinds: ['OPTION_SELECTION']});
  }

  async timeline(sessionId: string, after: number): Promise<PortTimelineEvent[]> {
    const runs = this.runs.get(sessionId) ?? [];
    if (!runs.length) return [];  // 没有请求坐标时无法定位 run，报告层会提示轨迹缺失
    const events: PortTimelineEvent[] = [];
    // 每次派发对应一个 run；报告核对该会话的全部派发记录，因此逐个 run 拉取后合并。
    // 各 run 的 sequence 从 1 重新计数，这里按派发顺序给后面的 run 加偏移，保证合并后单调递增。
    // 调用 ID → 该次调用的输出文本。NextAgent 把工具结果放在进度事件里，完成事件只带状态。
    const outputs = new Map<string, string>();
    for (const [index, run] of runs.entries()) {
      const offset = index * 1_000_000;
      let afterSequence = Math.max(0, after - offset);
      for (;;) {
        const page = await this.call<{events: any[]; nextAfterSequence?: number}>(
          'GET', `/sessions/${sessionId}/runs/${encodeURIComponent(run.runId)}/events?afterSequence=${afterSequence}&limit=1000`);
        for (const envelope of page.events ?? []) {
          const payload = envelope.payload ?? {};
          // 工具回执是进度事件里带「输出」标记的那一段；其余 DETAIL 是输入、SQL 等过程说明，不计入回执。
          if (envelope.eventType === 'CAPABILITY_PROGRESS' && payload.toolEventType === 'DETAIL' && typeof payload.content === 'string' &&
              payload.content.includes('**输出**')) {
            const key = String(payload.executionId ?? '');
            const output = payload.content.slice(payload.content.indexOf('**输出**') + '**输出**'.length)
              .replace(/^\s*~~~(?:text)?\s*\n/, '').replace(/\n~~~\s*$/, '');
            outputs.set(key, (outputs.get(key) ?? '') + output);
          }
          events.push(...this.toTimeline(sessionId, envelope, run, offset, outputs));
        }
        if (page.nextAfterSequence === undefined) break;
        afterSequence = page.nextAfterSequence;
      }
    }
    return events;
  }

  /** 把 NextAgent 信封映射为报告统计所需的 DSH 事件形状。 */
  /** 一个信封可以映射为零到多条 DSH 事件。 */
  private toTimeline(sessionId: string, envelope: any, run: Run, offset: number, outputs: Map<string, string>): PortTimelineEvent[] {
    const seq = offset + Number(envelope.sequence ?? 0);
    const time = Number(envelope.createdAt ?? 0);
    const type = envelope.eventType;
    const payload = envelope.payload ?? {};
    if (type === 'REQUEST_ACCEPTED') {
      // 报告按考官的派发号定位派发点，并回看它之前的 turn/start 作为作答起点。
      // NextAgent 不公开幂等键，派发号取自本次 run 的记录。
      return [
        {seq: seq - 0.5, time, type: 'turn/start', data: {turn: 1}},
        {seq, time, type: 'user/message', data: {source: {kind: 'user', rpcId: run.dispatchId}, role: 'user'}},
      ];
    }
    return [this.toTimelineOne(sessionId, envelope, offset, outputs)];
  }

  private toTimelineOne(sessionId: string, envelope: any, offset: number, outputs: Map<string, string>): PortTimelineEvent {
    const seq = offset + Number(envelope.sequence ?? 0);
    const time = Number(envelope.createdAt ?? 0);
    const type = envelope.eventType;
    const payload = envelope.payload ?? {};
    if (type === 'CAPABILITY_STARTED') {
      const callId = String(payload.executionId ?? seq);
      return {seq, time, type: 'tool/call', data: {callId, name: toolName(payload.capabilityId), arguments: JSON.stringify(payload.args ?? {})}};
    }
    if (type === 'CAPABILITY_COMPLETED') {
      const callId = String(payload.executionId ?? seq);
      const failed = payload.status === 'FAILED' || payload.error !== undefined;
      // 成功时回执是该次调用积累的输出文本，以 Succeed 等前缀开头；失败时回执是错误文本。
      const text = failed ? String(payload.error?.message ?? payload.safeSummary ?? payload.error ?? 'Error')
        : (outputs.get(callId) ?? '').trim();
      return {seq, time, type: 'tool/result', data: {callId, message: {toolCallId: callId, isError: failed, content: [{type: 'text', text}]}}};
    }
    if (type === 'USER_INPUT_REQUIRED') {
      return {seq, time, type: 'tool/call', data: {callId: String(payload.pendingInputId), name: 'ask_user_question', arguments: JSON.stringify({questions: payload.interaction?.content?.questions ?? []})}};
    }
    if (type === 'USER_INPUT_RECEIVED') {
      // 带上已投递的答复：报告用澄清回执里的 answers 定位 advance 推进的下一问。
      const answers = this.delivered.get(JSON.stringify([sessionId, String(payload.pendingInputId)])) ?? [];
      return {seq, time, type: 'tool/result', data: {callId: String(payload.pendingInputId),
        message: {toolCallId: String(payload.pendingInputId), content: [{type: 'text', text: JSON.stringify({answers})}]}}};
    }
    if (type === 'USER_INPUT_TIMEOUT' || type === 'USER_INPUT_CANCELED') {
      return {seq, time, type: 'tool/result', data: {callId: String(payload.pendingInputId), message: {toolCallId: String(payload.pendingInputId),
        isError: true, content: [{type: 'text', text: 'Error: 待办已失效'}]}}};
    }
    if (type === 'REQUEST_COMPLETED' || type === 'REQUEST_CANCELED' || type === 'REQUEST_SUPERSEDED') {
      return {seq, time, type: 'turn/end', data: {reason: {kind: type === 'REQUEST_COMPLETED' ? 'completed' : 'canceled'}}};
    }
    return {seq, time, type: 'event', data: payload};
  }

  close() {
    for (const controller of this.aborts.values()) controller.abort();
    this.aborts.clear();
  }
}
