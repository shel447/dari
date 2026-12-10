import {initialSession, reduceSession} from './session-state.ts';
import type {Profile} from './profile.ts';
import {measureQuestions, type Dispatch, type PlannedQuestion} from './report.ts';
import type {CandidatePort, PortEvent} from './port.ts';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 交给调用方看的形状：只暴露「是什么、要我决定什么」，不带投递用的内部字段。
function publicItem(item) {
  if (item.kind === 'question') return {kind: 'question', questions: item.questions};
  return {kind: 'approval', toolName: item.toolName, reason: item.reason};
}

// ── 服务 ───────────────────────────────────────────────────────────────────────

function sessionHandler(state, cwd, port: CandidatePort) {
  // 状态机：none → idle → running → pending → running → idle
  let sessionId = state.sessionId;
  let session = initialSession(state.phase ?? (sessionId ? 'running' : 'none'));
  function dispatch(event: Parameters<typeof reduceSession>[1]) {
    const result = reduceSession(session, event);
    session = result.state;
    return result.effects;
  }
  const ticket = () => ({turn: session.turn, revision: session.revision, id: randomUUID()});
  const offered = new Map();
  let seqAtTurnStart = state.seqAtTurnStart ?? -1;
  let lastReply = '';
  let completed;
  let question = state.question ?? null;
  let plan: PlannedQuestion[] = [];
  let position = -1;
  const dispatches: Dispatch[] = [];
  let queueFinished = false;
  let advancing = false;
  let context: Omit<PlannedQuestion, 'text'> | null = null;
  let unconfirmedPrompt: string | undefined;
  function questionContext(entry: PlannedQuestion) {
    const {task_index, task_id, question_number, question_count} = entry;
    return {task_index, task_id, question_number, question_count};
  }
  let lastReconcile = -Infinity;
  let reconciliation;
  let sendingPrompt = false;
  let unsubscribe = () => {};
  let subscription = 0;
  function subscribe() {
    const current = ++subscription;
    unsubscribe();
    if (sessionId) unsubscribe = port.subscribe(sessionId, event => {
      if (current === subscription) dispatch({type: 'stream', turn: session.turn, event, context});
    });
  }
  subscribe();

  async function reconcile(timeoutMs) {
    const read = ticket();
    if (reconciliation?.turn === read.turn) return reconciliation.promise;
    if (!dispatch({type: 'read-start', ticket: read}).includes('query')) return;
    lastReconcile = performance.now();
    const promise = port.settle(sessionId, seqAtTurnStart, timeoutMs).then(result => {
      const effects = dispatch({type: 'summary', ticket: read, result, context});
      for (const effect of effects) {
        if (effect === 'recover-pending') port.recoverPending?.(sessionId);
        if (effect === 'complete') {
          lastReply = result.reply ?? '';
          const id = JSON.stringify([sessionId, seqAtTurnStart]);
          if (seqAtTurnStart >= 0 && state.acknowledged !== id) completed = {kind: 'completed', id, reply: lastReply, context};
        }
      }
    });
    reconciliation = {turn: read.turn, promise};
    try { await promise; } finally { if (reconciliation?.promise === promise) reconciliation = undefined; }
  }

  async function waitSettled(timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    const currentGeneration = session.turn;
    for (;;) {
      if (currentGeneration !== session.turn) return { status: 'aborted' };
      if (session.pending.length) {
        for (const item of session.pending) {
          if (!session.pending.some(candidate => candidate.eventId === offered.get(item.kind))) offered.set(item.kind, item.eventId);
        }
        const items = session.pending.filter(item => offered.get(item.kind) === item.eventId);
        return { status: 'pending', items: items.map(publicItem) };
      }
      if (session.phase === 'idle') return { status: 'done', reply: lastReply };
      if (!sessionId) throw Error('还没有会话，先 new-session');
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        if (session.recovering) throw Error('宿主仍在等待介入，待办详情尚未恢复，可用 wait 重试');
        return { status: 'waiting' };
      }
      if (!sendingPrompt && performance.now() - lastReconcile >= 10_000) {
        await reconcile(Math.ceil(Math.min(1000, remaining)));
      } else {
        await sleep(Math.min(250, remaining));
      }
    }
  }

  const answerPending = async (item, byQuestion, next?: PlannedQuestion) => {
    if (!item) throw new Error('当前没有待澄清的问题');
    const currentGeneration = session.turn;
    const answers = Object.fromEntries(item.questions.map(q => [q.id, byQuestion[q.id] ?? '']));
    if (next) {
      const last = item.questions.at(-1);
      answers[last.id] = [answers[last.id], next.text].filter(Boolean).join('\n\n');
    }
    const previousContext = context;
    const nextContext = next && questionContext(next);
    if (next) context = nextContext;
    try {
      await submitAnswer(item, () => port.answerQuestion(sessionId, item.eventId, answers, item.form));
      if (next) {
        dispatches.push({question: next, after: seqAtTurnStart, answers: item.questions.map(q => ({id: q.id, custom: answers[q.id]}))});
        position += 1;
      }
    } catch (error) {
      if (next && currentGeneration === session.turn) {
        dispatch({type: 'restore-context', current: nextContext, previous: previousContext});
        context = previousContext;
      }
      throw error;
    }
  };

  // 审批结论交给驱动按框架词表编码。
  async function answerApproval(item, decision) {
    if (decision !== 'allow' && decision !== 'reject') throw new Error('approve 需要 allow 或 reject');
    if (!item) throw new Error('当前没有待审批的请求');
    await submitAnswer(item, () => port.answerApproval(sessionId, item.eventId, decision));
  }

  async function submitAnswer(item, execute) {
    const operation = ticket();
    const commands = dispatch({type: 'answer-start', ticket: operation, pendingId: item.eventId});
    if (!commands.includes('submit-answer')) throw Error('待办已失效或正在投递');
    try { await execute(); } catch (error) {
      dispatch({type: 'answer-end', ticket: operation, pendingId: item.eventId, success: false});
      throw error;
    }
    const effects = dispatch({type: 'answer-end', ticket: operation, pendingId: item.eventId, success: true});
    if (!effects.includes('answer-accepted')) throw Error('会话已更换');
    if (offered.get(item.kind) === item.eventId) offered.delete(item.kind);
    lastReconcile = -Infinity;
  }

  function nextItems() {
    const pending = session.pending.filter(item => !session.answers.has(item.eventId));
    if (pending.length) {
      const presented = new Set();
      return pending.map(item => {
        if (!presented.has(item.kind)) offered.set(item.kind, item.eventId);
        presented.add(item.kind);
        return {...publicItem(item), id: String(item.eventId), question, context: item.context ?? null};
      });
    }
    if (completed) return [{...completed, question}];
    if (sessionId && (session.phase === 'running' || session.phase === 'pending') && !sendingPrompt && !session.answers.size && performance.now() - lastReconcile >= 10_000) {
      void reconcile(1000).catch(() => {});
    }
    return [];
  }

  async function answer(kind, itemId, sendAnswer) {
    const item = session.pending.find(candidate => candidate.kind === kind &&
      (itemId === undefined ? candidate.eventId === offered.get(kind) : String(candidate.eventId) === itemId));
    if (!item) throw Error('待办已失效或尚未呈现');
    if (session.answers.has(item.eventId)) throw Error('正在投递这项决策');
    await sendAnswer(item);
  }

  let creating = false;
  function deliverPrompt(requestId: string, text: string) {
    return port.sendPrompt(sessionId, requestId, text);
  }

  const handle = async (method: string, path: string, payload: {itemId?: string | null; items?: {item_id: string; answers: Record<string, string>}[]; advance?: boolean; [key: string]: unknown} = {}) => {
    const send = (code, body) => ({code, body});
    const read = callback => callback(payload);
    const finish = async (defer, timeoutSeconds) => send(200, defer
      ? {status: 'accepted'}
      : await waitSettled(Math.max(5, Number(timeoutSeconds ?? 180)) * 1000));

    if (method === 'POST' && path === '/enqueue-tasks') {
      const additions = payload.plan as PlannedQuestion[];
      const offset = (plan.at(-1)?.task_index ?? -1) + 1;
      plan.push(...additions.map(entry => ({...entry, task_index: offset + entry.task_index})));
      return send(200, {queued: additions.filter(entry => entry.question_number === 0).length});
    }

    if (method === 'POST' && path === '/advance') {
      if (!plan.length) return send(409, {error: '会话没有任务清单'});
      if (advancing || sendingPrompt || session.answers.size) return send(409, {error: '会话正在处理决策'});
      advancing = true;
      try {
        if (sessionId && (session.phase === 'running' || session.phase === 'pending') && !session.pending.length && !unconfirmedPrompt) {
          await reconcile(1000);
        }
        if (!unconfirmedPrompt && (session.pending.length || session.phase !== 'idle' || (position >= 0 && !completed && !queueFinished))) {
          return send(409, {error: '当前轮次尚未完成'});
        }
        const next = plan[position + 1];
        if (!next) {
          completed = undefined;
          queueFinished = true;
          return send(200, {status: 'accepted', progress: {progress: 'finished'}});
        }

        const requestId = unconfirmedPrompt ?? randomUUID();
        const reply = await handle('POST', '/ask', {
          defer: true, requestId, text: next.text,
          questionId: next.task_id, nextContext: questionContext(next),
        });
        if (reply.code >= 400) return reply;
        dispatches.push({question: next, after: seqAtTurnStart, requestId});
        position += 1;
        queueFinished = false;
        return send(200, {status: 'accepted', progress: {progress: 'dispatched', context}});
      } finally {
        advancing = false;
      }
    }

    if (method === 'POST' && path === '/clarify') {
      const {items, advance} = payload;
      if (advancing || session.answers.size) return send(409, {error: '会话正在处理决策'});
      const ids = Array.isArray(items) ? items.map(entry => entry.item_id) : [];
      if (!ids.length || new Set(ids).size !== ids.length ||
          ids.some(id => !session.pending.some(item => item.kind === 'question' && String(item.eventId) === id))) {
        return send(409, {error: '请使用不同的有效澄清待办 ID'});
      }
      for (const entry of items) {
        const pending = session.pending.find(item => String(item.eventId) === entry.item_id);
        if (!entry.answers || Object.keys(entry.answers).length !== pending.questions.length ||
            pending.questions.some(question => !Object.hasOwn(entry.answers, question.id) ||
              typeof entry.answers[question.id] !== 'string')) {
          return send(400, {error: 'answers 须包含该待办下每个问题的文本答案'});
        }
      }
      const next = advance === true ? plan[position + 1] : undefined;
      if (advance === true && (!next || next.task_index !== plan[position]?.task_index || session.pending.length !== items.length)) {
        return send(409, {error: '续问须回答当前全部待办，且任务还有下一问'});
      }
      advancing = true;
      try {
        for (const [index, entry] of items.entries()) {
          await answer('question', entry.item_id, item =>
            answerPending(item, entry.answers, index === items.length - 1 ? next : undefined));
        }
        return send(200, {status: 'accepted'});
      } catch (error) {
        return send(409, {error: String(error?.message ?? error)});
      } finally {
        advancing = false;
      }
    }

    if (method === 'GET' && path === '/report') {
      const snapshot = [...dispatches];
      if (!snapshot.length) return send(200, {rows: []});
      if (advancing || sendingPrompt || session.phase !== 'idle') throw Error('请在当前问完成后生成考官报告');
      const after = snapshot[0].after;
      const events = await port.timeline(sessionId, after);
      return send(200, {rows: measureQuestions(events, snapshot, payload.profile as Profile)});
    }

    if (method === 'GET' && path === '/state') return send(200, { sessionId: sessionId ?? null, cwd, phase: session.phase, pending: session.pending.map(publicItem) });

    if (method === 'POST' && path === '/approve') {
      return read(async ({ decision, timeoutSeconds, defer, itemId }) => {
        try {
          if (decision !== 'allow' && decision !== 'reject') return send(400, { error: 'approve 需要 allow 或 reject' });
          await answer('approval', itemId, item => answerApproval(item, decision));
          return await finish(defer, timeoutSeconds);
        } catch (error) { return send(409, { error: String(error?.message ?? error) }); }
      });
    }

    if (method === 'POST' && path === '/new-session') {
      return read(async ({cwd: requestedCwd, title, agentPreset}) => {
        if (creating || advancing || sendingPrompt || session.answers.size) return send(409, {error: '会话正在处理请求'});
        creating = true;
        try {
          const directory = requestedCwd === undefined ? cwd : resolveWorkspace(requestedCwd);
          const created = await port.createSession({title, agentPreset, cwd: directory});
          cwd = created.workspace ?? directory;
          sessionId = created.sessionId;          // 放弃旧会话
          dispatch({type: 'turn', phase: 'idle'});
          offered.clear();
          seqAtTurnStart = -1; lastReply = '';
          completed = undefined; question = null; context = null;
          plan = []; position = -1; queueFinished = false; unconfirmedPrompt = undefined;
          lastReconcile = -Infinity;
          subscribe();
          // 回执只带有值的字段：NextAgent 不支持改标题，DSH 改标题失败时不带 title。
          const reply: Record<string, unknown> = {sessionId, cwd};
          if (created.title !== undefined) reply.title = created.title;
          if (created.title_error !== undefined) reply.title_error = created.title_error;
          return send(200, reply);
        } catch (error) { return send(409, {error: String(error?.message ?? error)}); }
        finally { creating = false; }
      });
    }

    if (method === 'POST' && path === '/ask') {
      return read(async ({ text, timeoutSeconds, defer, questionId, requestId, nextContext }) => {
        try {
          if (!sessionId) throw new Error('还没有会话；先 new-session');
          if (unconfirmedPrompt) {
            if (requestId !== unconfirmedPrompt || sendingPrompt) throw Error('请重试上一次 Advance');
            sendingPrompt = true;
            try {
              await deliverPrompt(requestId, text);
              unconfirmedPrompt = undefined;
              return await finish(defer, timeoutSeconds);
            } finally {
              sendingPrompt = false;
            }
          }
          const previousGeneration = session.turn;
          if (session.phase === 'running' && !session.pending.length && !sendingPrompt) await reconcile(1000);
          if (previousGeneration !== session.turn) throw Error('会话或轮次已更换');
          if (session.phase !== 'idle' || sendingPrompt || session.pending.length) {
            const blocked = session.pending.length
              ? session.pending.map(i => i.kind === 'approval' ? `等待审批 ${i.toolName}` : '等待澄清').join(' / ')
              : '考生作答中';
            throw new Error(`当前不能发问（${blocked}）`);
          }
          if (!text?.trim()) throw new Error('ask 需要文本');
          if (plan.length && (position >= 0 || advancing) && !requestId) throw Error('任务清单须通过 Advance 推进');
          const previous = {completed, question, context, seqAtTurnStart, lastReply, phase: session.phase};
          dispatch({type: 'turn', phase: 'idle'});
          const currentGeneration = session.turn;
          if (previous.seqAtTurnStart >= 0) subscribe();
          const target = sessionId;
          sendingPrompt = true;
          try {
            const view = await port.snapshot(target);
            if (currentGeneration !== session.turn) throw Error('会话已更换');
            if (view.running) {
              dispatch({type: 'phase', phase: 'running'});
              throw Error('当前会话仍有活动，请用 wait 查看');
            }
            completed = undefined;
            question = questionId ?? text.match(/^任务 ([A-Z0-9]+-\d+)：/)?.[1] ?? null;
            context = nextContext ?? null;
            seqAtTurnStart = view.cursor;
            dispatch({type: 'phase', phase: 'running'});
            lastReply = '';
            lastReconcile = -Infinity;
            if (requestId) unconfirmedPrompt = requestId;
            await deliverPrompt(requestId ?? randomUUID(), text);
            unconfirmedPrompt = undefined;
            if (currentGeneration !== session.turn) throw Error('会话已更换');
          } catch (error) {
            if (currentGeneration === session.turn && !unconfirmedPrompt) {
              ({completed, question, context, seqAtTurnStart, lastReply} = previous);
              dispatch({type: 'phase', phase: previous.phase});
            }
            throw error;
          } finally {
            sendingPrompt = false;
          }
          return await finish(defer, timeoutSeconds);
        } catch (error) { return send(409, { error: String(error?.message ?? error) }); }
      });
    }

    return send(404, { error: 'not found' });
  };
  return {handle, nextItems, created: () => Boolean(sessionId), id: () => sessionId, close() { subscription++; dispatch({type: 'turn', phase: 'none'}); unsubscribe(); }};
}

export function resolveWorkspace(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) throw Error('--cwd 需要工作区路径');
  return resolve(cwd);
}

export function sessionName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw Error('会话名须为 1–64 个字母、数字、下划线或连字符，且以字母或数字开头');
  }
  return name;
}

export function createExamRuntime({port, defaultCwd}: {port: CandidatePort; defaultCwd?: string}) {
  let closed = false;
  const sessions = new Map<string, ReturnType<typeof sessionHandler>>();
  const followed = new Set<string>();

  function getSession(name: string, create = false, initialState?: {cwd?: string; sessionId?: string; phase?: string; seqAtTurnStart?: number}) {
    sessionName(name);
    let session = sessions.get(name);
    if (!create && !session?.created()) throw Error('会话不存在：' + name);
    if (!session) {
      session = sessionHandler(initialState ?? {}, initialState?.cwd ?? defaultCwd ?? null, port);
      sessions.set(name, session);
    }
    return session;
  }

  async function dispatch(method, request, name, payload: {sessionId?: string; defer?: boolean} = {}, signal?: AbortSignal) {
    const url = new URL(request, 'http://localhost');
    const send = body => ({code: 200, body});
    try {
      if (method === 'POST' && ['/follow', '/unfollow'].includes(url.pathname)) {
        sessionName(name);
        const enabled = url.pathname === '/follow';
        if (enabled) getSession(name);
        if (enabled) followed.add(name);
        else followed.delete(name);
        return send({status: 'accepted'});
      }
      if (method === 'POST' && url.pathname === '/attach') {
        sessionName(name);
        const {sessionId} = payload;
        if (typeof sessionId !== 'string' || !sessionId.trim()) throw Error('需要考生会话 ID');
        if (closed) throw Error('考官连接已关闭');
        if (sessions.has(name)) throw Error('会话名已存在：' + name);
        if ([...sessions.values()].some(session => session.id() === sessionId)) throw Error('该考生会话已接入');
        const view = await port.attachSession(sessionId);
        getSession(name, true, {sessionId, cwd: view.workspace ?? null, phase: view.phase, seqAtTurnStart: view.phase === 'running' ? view.cursor : -1});
        return send({name, sessionId, cwd: view.workspace ?? null, phase: view.phase});
      }
      if (method === 'GET' && url.pathname === '/sessions') {
        const entries = await Promise.all([...sessions].filter(([, session]) => session.created()).map(async ([name, session]) => {
          const {body} = await session.handle('GET', '/state', {});
          return {name, sessionId: body.sessionId, cwd: body.cwd, phase: body.phase, followed: followed.has(name)};
        }));
        return send({sessions: entries});
      }
      if (typeof name !== 'string') throw Error('需要具名会话');
      const session = getSession(name, method === 'POST' && request === '/new-session');
      const reply = await session.handle(method, url.pathname, payload);
      if (method === 'POST' && payload.defer === true && reply.body.status === 'accepted') {
        if (reply.body.progress?.progress === 'finished') followed.delete(name);
        else followed.add(name);
      }
      return reply;
    } catch (error) {
      return {code: 400, body: {error: error.message}};
    }
  }

  return {
    dispatch,
    port,
    pending() {
      return {
        active: !closed && followed.size > 0,
        items: closed ? [] : [...followed].flatMap(session =>
          getSession(session).nextItems().map(item => ({...item, session}))),
      };
    },
    close() {
      closed = true;
      for (const session of sessions.values()) session.close();
      port.close();
    },
  };
}

export async function waitForItems(timeout: number, snapshot, signal?: AbortSignal) {
  const response = items => ({
    status: 'item',
    pending: items.map(({session, id, kind, ...item}) => ({
      ...item, kind: {completed: 'Completed', question: 'Clarification', approval: 'Approval'}[kind],
      session_name: session, item_id: id,
    })),
  });
  const initial = snapshot();
  if (signal?.aborted) return {status: 'idle', pending: []};
  if (initial.items.length) return response(initial.items);
  const deadline = performance.now() + timeout * 1000;
  const seen = new Set();
  let debounceLimit;
  let quietUntil;
  while (!signal?.aborted) {
    const {items, active} = snapshot();
    const now = performance.now();
    if (items.length) {
      debounceLimit ??= now + 1200;
      for (const item of items) {
        const key = JSON.stringify([item.connection, item.session, item.kind, item.id]);
        if (!seen.has(key)) {
          seen.add(key);
          quietUntil = now + 400;
        }
      }
      const returnAt = Math.min(quietUntil, debounceLimit);
      if (now >= returnAt || now >= deadline) return response(items);
      await sleep(Math.min(100, returnAt - now));
    } else {
      if (!active || now >= deadline) return {status: 'idle', pending: []};
      debounceLimit = undefined;
      seen.clear();
      await sleep(Math.min(100, deadline - now));
    }
  }
  return {status: 'idle', pending: []};
}
