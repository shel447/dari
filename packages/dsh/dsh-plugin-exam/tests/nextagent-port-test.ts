import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createExamRuntime} from '../src/runtime.ts';
import {NextAgentPort} from '../src/nextagent-port.ts';
import type {PortEvent} from '../src/port.ts';

// 用内存假服务模拟 NextAgent Web 通道，验证 NextAgentPort 的协议翻译与状态机的完整流程。
// 场景：发题后直接完成、发题后提澄清再完成、审批待办、SSE 断线后对账。

type Held = {disconnect: () => void; respond: (body: unknown) => void};
function fakeNextAgent() {
  const state = {
    sessions: [] as string[],
    requests: [] as {sessionId: string; text: string; idempotencyKey: string}[],
    answers: [] as {sessionId: string; pendingId: string; body: any}[],
    anchors: [] as (string | null)[],
    pending: new Map<string, any>(),
    streams: new Map<string, Held[]>(),
    /** runId → 该次请求的事件；sequence 在每个 run 内从 1 计数，与 NextAgent 一致 */
    events: new Map<string, any[]>(),
    /** sessionId → 最近一次请求的 requestId 与 runId */
    current: new Map<string, {requestId: string; runId: string}>(),
    /** 请求计数，用于分配 requestId 与 runId */
    counter: 0,
    sequence: 0,
    status: new Map<string, string>(),
  };
  const push = (sessionId: string, eventType: string, payload: unknown) => {
    const runId = state.current.get(sessionId)?.runId ?? 'run0';
    const sequence = (state.events.get(runId)?.length ?? 0) + 1;
    if (eventType === 'USER_INPUT_REQUIRED') state.pending.set(sessionId, payload);
    if (eventType === 'USER_INPUT_RECEIVED') state.pending.delete(sessionId);
    const envelope = {timelineEventRef: runId + ':' + sequence, eventId: `${runId}-e${sequence}`, sessionId, sequence, eventType, payload, createdAt: Date.now()};
    (state.events.get(runId) ?? state.events.set(runId, []).get(runId)!).push(envelope);
    for (const held of state.streams.get(sessionId) ?? []) held.respond(envelope);
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace('/api/v1', '');
    const json = (code: number, body: unknown) => { res.writeHead(code, {'content-type': 'application/json'}); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && path === '/health') return json(200, {ok: true});
    if (req.method === 'POST' && path === '/sessions') {
      const sessionId = `ns-${state.sessions.length + 1}`;
      state.sessions.push(sessionId);
      return json(200, {sessionId, displayTitle: '', lastActivityAt: 0});
    }
    const active = /^\/sessions\/([^/]+)\/active-run$/.exec(path);
    if (req.method === 'GET' && active) {
      const running = state.status.get(active[1]) === 'running';
      const current = state.current.get(active[1]);
      return json(200, {activeRun: running && current ? {...current, status: 'EXECUTING'} : null});
    }
    const submit = /^\/sessions\/([^/]+)\/requests$/.exec(path);
    if (req.method === 'POST' && submit) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const input = JSON.parse(body);
        state.requests.push({sessionId: submit[1], text: input.inputText, idempotencyKey: input.idempotencyKey});
        state.status.set(submit[1], 'running');
        const n = ++state.counter;
        state.current.set(submit[1], {requestId: `r${n}`, runId: `run${n}`});
        push(submit[1], 'REQUEST_ACCEPTED', {status: 'ACCEPTED'});
        json(200, {sessionId: submit[1], requestId: `r${n}`, runId: `run${n}`, attempt: 1});
      });
      return;
    }
    const summary = /^\/sessions\/([^/]+)\/requests\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && summary) {
      const current = state.current.get(summary[1]);
      const status = current?.requestId === summary[2] ? state.status.get(summary[1]) : 'idle';
      const input = state.pending.get(summary[1]);
      if (input && status === 'running') return json(200, {status: 'EXECUTING', activePendingInputs: [{...input, id: input.pendingInputId}]});
      if (status === 'running') return json(200, {sessionId: summary[1], requestId: summary[2], status: 'EXECUTING', updatedAt: 0, activePendingInputs: [], hasActivePendingInputs: false, pendingReadSequence: 0});
      return json(200, {sessionId: summary[1], requestId: summary[2], status: 'COMPLETED', updatedAt: 0, activePendingInputs: [], hasActivePendingInputs: false, pendingReadSequence: 0,
        terminalResult: {content: '已交付', contentType: 'text/markdown'}});
    }
    const answer = /^\/sessions\/([^/]+)\/pending-inputs\/([^/]+)\/answer$/.exec(path);
    if (req.method === 'POST' && answer) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { state.answers.push({sessionId: answer[1], pendingId: answer[2], body: JSON.parse(body)}); json(200, {sessionId: answer[1], pendingInputId: answer[2], status: 'RECEIVED'}); });
      return;
    }
    const events = /^\/sessions\/([^/]+)\/runs\/([^/]+)\/events$/.exec(path);
    if (req.method === 'GET' && events) return json(200, {availability: 'AVAILABLE', events: state.events.get(events[2]) ?? []});
    const stream = /^\/sessions\/([^/]+)\/stream$/.exec(path);
    if (req.method === 'GET' && stream) {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      const anchor = url.searchParams.get('lastSeenSequence');
      state.anchors.push(anchor);
      for (const runId of state.current.get(stream[1]) ? [...state.events.keys()] : []) {
        for (const envelope of state.events.get(runId) ?? []) if (envelope.sequence > Number(anchor)) res.write(`data: ${JSON.stringify(envelope)}\n\n`);
      }
      const held = {disconnect: () => res.end(), respond: (envelope: unknown) => res.write(`data: ${JSON.stringify(envelope)}\n\n`)};
      state.streams.set(stream[1], [...(state.streams.get(stream[1]) ?? []), held]);
      req.on('close', () => state.streams.set(stream[1], (state.streams.get(stream[1]) ?? []).filter(item => item !== held)));
      return;
    }
    json(404, {error: {code: 'NOT_FOUND', message: path, retryable: false}});
  });
  return {state, push, listen: () => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as {port: number}).port}`))),
    close: () => new Promise(resolve => server.close(resolve))};
}

const tick = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

// ── 事件归一化 ────────────────────────────────────────────────────────────────
{
  const port = new NextAgentPort({url: 'http://localhost'});
  const translate = (port as any).translate.bind(port);
  const raised = translate('s', {eventType: 'USER_INPUT_REQUIRED', payload: {pendingInputId: 'p1', kind: 'QUESTION',
    interaction: {contentType: 'application/vnd.nextagent.form+json', content: {questions: [{prompt: '窗口？', options: [{label: '近 3 天', value: 'v1'}, {label: '近 7 天', value: 'v2'}]}]}}}});
  assert.deepEqual(raised.map(({form, ...event}) => event), [{type: 'question-raised', pendingId: 'p1', questions: [{id: 'q0', text: '窗口？', options: ['近 3 天', '近 7 天'], multiSelect: false}]}]);
  const approval = translate('s', {eventType: 'USER_INPUT_REQUIRED', payload: {pendingInputId: 'p2', kind: 'AUTHORIZATION',
    source: {kind: 'CAPABILITY', capabilityId: 'dari_submit'}, interaction: {content: {capabilityName: 'dari_submit', prompt: '允许提交？'}}}});
  assert.equal(approval[0].type, 'approval-raised');
  assert.equal((approval[0] as any).toolName, 'dari_submit');
  const handoff = translate('s', {eventType: 'USER_INPUT_REQUIRED', payload: {pendingInputId: 'p3', kind: 'HUMAN_HANDOFF'}});
  assert.equal((handoff[0] as any).toolName, 'HUMAN_HANDOFF');
  assert.deepEqual(translate('s', {eventType: 'USER_INPUT_CANCELED', payload: {pendingInputId: 'p1'}}), [{type: 'pending-cancelled', pendingId: 'p1'}]);
  assert.deepEqual(translate('s', {eventType: 'LLM_CONTENT_DELTA', payload: {}}), []);
}

// ── 端到端：发题 → 澄清 → 回答 → 完成 ───────────────────────────────────────
{
  const fake = fakeNextAgent();
  const base = await fake.listen();
  const port = new NextAgentPort({url: base});
  const runtime = createExamRuntime({port, defaultCwd: '/tmp'});
  try {
    const created = await runtime.dispatch('POST', '/new-session', 's1', {});
    assert.equal(created.code, 200);
    const sessionId = created.body.sessionId;

    const enqueued = await runtime.dispatch('POST', '/enqueue-tasks', 's1', {plan: [{task_index: 0, task_id: 'T1-001', question_number: 0, question_count: 1, text: '任务 T1-001：统计'}]});
    assert.equal(enqueued.body.queued, 1);

    // 等事件流建立后再派发；考生随后提出澄清。
    for (let i = 0; i < 20 && !fake.state.streams.get(sessionId)?.length; i++) await tick(50);
    assert.ok(fake.state.streams.get(sessionId)?.length, 'SSE 未建立');
    const advance = runtime.dispatch('POST', '/advance', 's1', {});
    await tick();
    fake.push(sessionId, 'CAPABILITY_STARTED', {executionId: 'c1', capabilityId: 'dari_kg_discover', args: {queries: []}});
    fake.push(sessionId, 'USER_INPUT_REQUIRED', {pendingInputId: 'p1', kind: 'QUESTION', interaction: {contentType: 'application/vnd.nextagent.form+json',
      content: {questions: [{prompt: '窗口？', options: [{label: '近 3 天', value: 'v1'}]}]}}});
    assert.equal((await advance).code, 200);

    // 上层通过 pending() 轮询待办，这里直接调用对应入口。
    runtime.dispatch('POST', '/follow', 's1', {});
    for (let i = 0; i < 20 && !runtime.pending().items.length; i++) await tick(100);
    const state = await runtime.dispatch('GET', '/state', 's1', {});
    const items = runtime.pending().items;
    assert.equal(items.length, 1, JSON.stringify(items));
    assert.equal(items[0].kind, 'question');
    assert.deepEqual(items[0].questions, [{id: 'q0', text: '窗口？', options: ['近 3 天'], multiSelect: false}]);

    // 临时帧序号不可用于回放。原澄清已在锚点处，重连后只能从请求摘要恢复。
    const anchor = fake.state.events.get('run1')!.at(-1).sequence;
    const held = fake.state.streams.get(sessionId)![0];
    held.respond({sequence: 9999, eventType: 'HEARTBEAT'});
    held.disconnect();
    for (let i = 0; i < 40 && fake.state.anchors.length < 2; i++) await tick();
    assert.deepEqual(fake.state.anchors, [null, String(anchor)]);
    for (let i = 0; i < 240 && !runtime.pending().items.length; i++) await tick();
    assert.deepEqual(runtime.pending().items[0]?.questions, items[0].questions);
    // 回答澄清：文本匹配选项标签时回投选项 value。
    const clarified = await runtime.dispatch('POST', '/clarify', 's1', {items: [{item_id: 'p1', answers: {q0: '近 3 天'}}]});
    assert.equal(clarified.code, 200, JSON.stringify(clarified.body));
    assert.ok(fake.state.answers.length, 'answer 请求未发出');
    assert.deepEqual(fake.state.answers[0].body, {answers: [['v1']], answerKinds: ['OPTION_SELECTION']});

    // 考生完成作答。
    fake.push(sessionId, 'USER_INPUT_RECEIVED', {pendingInputId: 'p1', kind: 'QUESTION'});
    fake.push(sessionId, 'CAPABILITY_COMPLETED', {executionId: 'c1', capabilityId: 'dari_kg_discover', result: 'ok'});
    fake.state.status.set(sessionId, 'idle');
    fake.push(sessionId, 'REQUEST_COMPLETED', {status: 'COMPLETED'});
    // 完成后 nextItems 产生 Completed 待办。
    for (let i = 0; i < 130 && !runtime.pending().items.some(item => item.kind === 'completed'); i++) await tick(100);
    const done = runtime.pending().items.find(item => item.kind === 'completed');
    assert.ok(done, JSON.stringify(runtime.pending().items));
    assert.equal(done.reply, '已交付');

    // 报告：NextAgent 事件已映射为 tool/call 与 tool/result。
    const report = await runtime.dispatch('GET', '/report', 's1', {profile: {version: 1, stages: [{name: '作答'}]}});
    assert.equal(report.code, 200, JSON.stringify(report.body));
    assert.equal(report.body.rows.length, 1);
    assert.equal(report.body.rows[0].phases[0].tools.dari_kg_discover.calls, 1);
    assert.equal(report.body.rows[0].phases[0].tools.ask_user_question.calls, 1);
  } finally {
    runtime.close();
    await fake.close();
  }
}

// ── 审批：approve 编码为 OPTION_SELECTION ─────────────────────────────────────
{
  const fake = fakeNextAgent();
  const base = await fake.listen();
  const port = new NextAgentPort({url: base});
  try {
    await port.createSession();
    const sessionId = 'ns-1';
    fake.state.status.set(sessionId, 'running');
    const events: PortEvent[] = [];
    port.subscribe(sessionId, event => events.push(event));
    await tick();
    fake.push(sessionId, 'USER_INPUT_REQUIRED', {pendingInputId: 'p9', kind: 'AUTHORIZATION', source: {kind: 'CAPABILITY', capabilityId: 'dari_submit'}});
    await tick();
    assert.equal(events[0].type, 'approval-raised');
    await port.answerApproval(sessionId, 'p9', 'allow');
    assert.deepEqual(fake.state.answers[0].body, {answers: [['approve']], answerKinds: ['OPTION_SELECTION']});
  } finally {
    port.close();
    await fake.close();
  }
}

// ── 同一会话连续答两题：报告包含两题 ─────────────────────────────────────────
// 每次派发对应一个 run，timeline 须合并该会话的全部 run，而不是只取最后一次。
{
  const fake = fakeNextAgent();
  const base = await fake.listen();
  const port = new NextAgentPort({url: base});
  const runtime = createExamRuntime({port, defaultCwd: '/tmp'});
  const profile = {version: 1, stages: [{name: '作答'}]} as const;
  try {
    const {body: created} = await runtime.dispatch('POST', '/new-session', 's1', {});
    const sessionId = created.sessionId;
    await runtime.dispatch('POST', '/enqueue-tasks', 's1', {plan: [
      {task_index: 0, task_id: 'A1-001', question_number: 0, question_count: 1, text: '任务 A1-001：第一题'},
      {task_index: 1, task_id: 'A1-002', question_number: 0, question_count: 1, text: '任务 A1-002：第二题'},
    ]});
    const finishRun = async (tool: string) => {
      await tick();
      fake.push(sessionId, 'CAPABILITY_STARTED', {executionId: `${tool}-c`, capabilityId: tool, args: {}});
      fake.push(sessionId, 'CAPABILITY_COMPLETED', {executionId: `${tool}-c`, capabilityId: tool, result: 'ok'});
      fake.state.status.set(sessionId, 'idle');
      fake.push(sessionId, 'REQUEST_COMPLETED', {status: 'COMPLETED'});
    };
    // 每题：派发 → 考生完成 → 等 Completed → 再 Advance 消费它并派发下一题。
    const waitCompleted = async () => { for (let i = 0; i < 30 && !runtime.pending().items.some(item => item.kind === 'completed'); i++) await tick(100); };
    runtime.dispatch('POST', '/follow', 's1', {});
    await runtime.dispatch('POST', '/advance', 's1', {}); await finishRun('dari_submit'); await waitCompleted();
    await runtime.dispatch('POST', '/advance', 's1', {}); await finishRun('dari_check'); await waitCompleted();
    await runtime.dispatch('POST', '/advance', 's1', {});

    assert.deepEqual(fake.state.requests.map(request => request.text), ['任务 A1-001：第一题', '任务 A1-002：第二题']);
    const events = await port.timeline(sessionId, 0);
    assert.equal(events.filter(event => event.type === 'user/message').length, 2, '两次派发都应有派发点');
    assert.ok(events.every((event, index) => index === 0 || event.seq > events[index - 1].seq), '合并后 seq 须单调递增');
    const report = await runtime.dispatch('GET', '/report', 's1', {profile});
    assert.equal(report.code, 200, JSON.stringify(report.body));
    assert.deepEqual(report.body.rows.map(row => row.task_id), ['A1-001', 'A1-002']);
    assert.deepEqual(report.body.rows.map(row => Object.keys(row.phases[0].tools)), [['dari_submit'], ['dari_check']]);
  } finally {
    runtime.close();
    await fake.close();
  }
}

// ── 同一运行内用澄清推进下一问：两问各自归档 ───────────────────────────────
// 带下一问题面的澄清答复是第二问的起点；接收事件的回执须带上已投递的答复。
{
  const fake = fakeNextAgent();
  const base = await fake.listen();
  const port = new NextAgentPort({url: base});
  const runtime = createExamRuntime({port, defaultCwd: '/tmp'});
  const profile = {version: 1, stages: [{name: '作答'}]} as const;
  try {
    const {body: created} = await runtime.dispatch('POST', '/new-session', 's1', {});
    const sessionId = created.sessionId;
    // 同一任务文件的两问：第 0 问的澄清带 advance，第 1 问由此开始。
    await runtime.dispatch('POST', '/enqueue-tasks', 's1', {plan: [
      {task_index: 0, task_id: 'T1-016', question_number: 0, question_count: 2, text: '任务 T1-016：首问'},
      {task_index: 0, task_id: 'T1-016', question_number: 1, question_count: 2, text: '追问 1'},
    ]});
    for (let i = 0; i < 20 && !fake.state.streams.get(sessionId)?.length; i++) await tick(50);
    runtime.dispatch('POST', '/advance', 's1', {});
    await tick();
    fake.push(sessionId, 'CAPABILITY_STARTED', {executionId: 'first', capabilityId: 'dari_kg_info', args: {}});
    fake.push(sessionId, 'USER_INPUT_REQUIRED', {pendingInputId: 'p-advance', kind: 'QUESTION', interaction: {contentType: 'application/vnd.nextagent.form+json',
      content: {questions: [{prompt: '窗口？', options: [{label: '近 3 天', value: 'v1'}]}]}}});
    for (let i = 0; i < 20 && !runtime.pending().items.length; i++) await tick(50);

    // 回答澄清并推进：答复里会追加下一问的题面。
    const clarified = await runtime.dispatch('POST', '/clarify', 's1', {items: [{item_id: 'p-advance', answers: {q0: '近 3 天'}}], advance: true});
    assert.equal(clarified.code, 200, JSON.stringify(clarified.body));
    fake.push(sessionId, 'USER_INPUT_RECEIVED', {pendingInputId: 'p-advance', kind: 'QUESTION'});
    fake.push(sessionId, 'CAPABILITY_COMPLETED', {executionId: 'first', capabilityId: 'dari_kg_info', result: 'ok'});
    await tick();
    fake.push(sessionId, 'CAPABILITY_STARTED', {executionId: 'second', capabilityId: 'dari_submit', args: {}});
    fake.push(sessionId, 'CAPABILITY_COMPLETED', {executionId: 'second', capabilityId: 'dari_submit', result: 'Succeed'});
    fake.state.status.set(sessionId, 'idle');
    fake.push(sessionId, 'REQUEST_COMPLETED', {status: 'COMPLETED'});
    runtime.dispatch('POST', '/follow', 's1', {});
    // 第二问完成后由对账产生 Completed，最多等 30 秒（对账间隔 10 秒）。
    for (let i = 0; i < 300 && !runtime.pending().items.some(item => item.kind === 'completed'); i++) await tick(100);
    assert.ok(runtime.pending().items.some(item => item.kind === 'completed'), '第二问应产生 Completed');

    const events = await port.timeline(sessionId, 0);
    const received = events.find(event => event.type === 'tool/result' && event.data.callId === 'p-advance');
    assert.ok(received, '应有澄清接收回执');
    const answers = JSON.parse(received.data.message.content[0].text).answers as {id: string; custom: string}[];
    assert.equal(answers[0].id, 'q0');
    assert.ok(answers[0].custom.startsWith('近 3 天'), '回执应带上已投递的答复');
    assert.ok(answers[0].custom.includes('追问 1'), '答复应带下一问题面');

    const report = await runtime.dispatch('GET', '/report', 's1', {profile});
    assert.equal(report.code, 200, JSON.stringify(report.body));
    assert.deepEqual(report.body.rows.map(row => `${row.task_id}:${row.question_number}`), ['T1-016:0', 'T1-016:1']);
    // 首问止于澄清调用，第二问从澄清回执开始，两问的工具调用各自归档。
    assert.deepEqual(report.body.rows[0].phases[0].tools, {dari_kg_info: {calls: 1, failures: 0}, ask_user_question: {calls: 1, failures: 0}});
    assert.deepEqual(report.body.rows[1].phases[0].tools, {dari_submit: {calls: 1, failures: 0}});
  } finally {
    runtime.close();
    await fake.close();
  }
}

// ── 三段统计：阶段规则按 DSH 的小写工具名与回执前缀书写 ─────────────────────
// NextAgent 的内置工具以大写开头，工具结果在进度事件里，完成事件只带状态。
{
  const fake = fakeNextAgent();
  const base = await fake.listen();
  const port = new NextAgentPort({url: base});
  const runtime = createExamRuntime({port, defaultCwd: '/tmp'});
  // 与 exam/profiles/dari.json 相同的阶段规则。
  const profile = {version: 1, stages: [
    {name: '学习'},
    {name: '创作', start: {tools: ['write', 'edit'], pathSuffix: '.dari'}},
    {name: '回看', start: {tools: ['dari_submit'], resultPrefix: 'Succeed'}},
  ], failurePrefixes: {dari_check: 'CheckFailed'}} as const;
  try {
    const {body: created} = await runtime.dispatch('POST', '/new-session', 's1', {});
    const sessionId = created.sessionId;
    await runtime.dispatch('POST', '/enqueue-tasks', 's1', {plan: [{task_index: 0, task_id: 'A1-001', question_number: 0, question_count: 1, text: '任务 A1-001'}]});
    runtime.dispatch('POST', '/follow', 's1', {});
    await runtime.dispatch('POST', '/advance', 's1', {});
    await tick();
    const tool = async (executionId: string, capabilityId: string, output: string, failed = false) => {
      // 参数字段与真实考生一致：写稿工具用 path，DARI 工具用 src_path。
      const args = ['Write', 'Edit'].includes(capabilityId) ? {path: 'workspace/A1-001.dari'} : {src_path: 'workspace/A1-001.dari'};
      fake.push(sessionId, 'CAPABILITY_STARTED', {executionId, capabilityId, args});
      fake.push(sessionId, 'CAPABILITY_PROGRESS', {executionId, capabilityId, toolEventType: 'DETAIL', content: `**输出**\n\n~~~text\n${output}\n~~~`});
      fake.push(sessionId, 'CAPABILITY_COMPLETED', failed ? {executionId, capabilityId, status: 'FAILED', error: {message: 'CheckFailed: 类型不匹配'}}
        : {executionId, capabilityId, status: 'SUCCEEDED'});
      await tick(20);
    };
    await tool('c1', 'dari_kg_info', 'knowledge');
    await tool('c2', 'Write', 'written');                                   // 创作起点
    await tool('c3', 'dari_check', 'CheckFailed: 类型不匹配', true);         // 失败一次
    await tool('c4', 'Edit', 'edited');
    await tool('c5', 'dari_check', 'Succeed\n-------\n- rows: Table');
    await tool('c6', 'dari_submit', 'Succeed\n-------\n- answer message: a1');  // 回看起点
    fake.state.status.set(sessionId, 'idle');
    fake.push(sessionId, 'REQUEST_COMPLETED', {status: 'COMPLETED'});
    for (let i = 0; i < 300 && !runtime.pending().items.some(item => item.kind === 'completed'); i++) await tick(100);

    const report = await runtime.dispatch('GET', '/report', 's1', {profile});
    assert.equal(report.code, 200, JSON.stringify(report.body));
    const [row] = report.body.rows;
    const [learn, create, review] = row.phases;
    assert.deepEqual(Object.keys(learn.tools).sort(), ['dari_kg_info']);
    // 阶段按调用发生的时刻归段：dari_submit 的调用在创作段内，它成功返回后才开始回看段。
    assert.deepEqual(Object.keys(create.tools).sort(), ['dari_check', 'dari_submit', 'edit', 'write'], '创作段从首次写稿到首次提交成功');
    assert.equal(create.tools.dari_check.failures, 1, '失败的 dari_check 按回执前缀计入');
    assert.equal(create.tools.dari_check.calls, 2);
    assert.deepEqual(Object.keys(review.tools), [], '提交之后没有新的调用，回看段为空');
    assert.ok(review.ms >= 0 && create.ms > 0 && learn.ms > 0, '三段时长均可计算');
  } finally {
    runtime.close();
    await fake.close();
  }
}

console.log('nextagent-port-test passed');
