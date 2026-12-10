import assert from 'node:assert/strict';
import {initialSession, reduceSession} from '../src/session-state.ts';

const initial = initialSession('running');
const question = (pendingId: string) => ({type: 'question-raised' as const, pendingId, questions: []});
const send = (s, event) => reduceSession(s, event).state;
const stream = (s, event) => send(s, {type: 'stream', turn: s.turn, event, context: null});
const first = stream(initial, question('p1'));
const ticket = {turn: first.turn, revision: first.revision, id: 'read'};
const stale = {type: 'summary', ticket, result: {phase: 'pending', pending: [question('p1')]}};
const reading = send(first, {type: 'read-start', ticket});
assert.equal(send(reading, stale).pending.length, 1);
const cancelled = stream(reading, {type: 'pending-cancelled', pendingId: 'p1'});
assert.deepEqual(send(cancelled, stale).pending, []);
const started = send(reading, {type: 'answer-start', ticket, pendingId: 'p1'});
const finish = {type: 'answer-end', ticket, pendingId: 'p1', success: true};
const during = {...ticket, revision: started.revision, id: 'read-during-answer'};
const concurrentRead = send(started, {type: 'read-start', ticket: during});
const answered = send(concurrentRead, finish);
assert.deepEqual(send(answered, {...stale, ticket: during}).pending, []);
assert.deepEqual(send(answered, stale).pending, []);
const parallel = stream(started, question('p2'));
assert.deepEqual(send(parallel, finish).pending.map(p => p.eventId), ['p2']);
assert.deepEqual(reduceSession(answered, finish).effects, []);
const next = send(stream(reading, {type: 'stream-broken'}), {type: 'turn', phase: 'running'});
assert.equal(send(next, stale), next);
assert.equal(send(next, {type: 'stream', turn: first.turn, event: question('old')}), next);
assert.equal(initial.pending.length, 0);

// 用可控的端口回执穿过真实 runtime，覆盖两个具名会话同时使用同一待办 ID。
const {createExamRuntime} = await import('../src/runtime.ts');
const listeners = new Map();
const reads = new Map();
const submits = [];
const port = {
  async attachSession() { return {phase: 'running', cursor: 1}; },
  subscribe(id, sink) { listeners.set(id, sink); return () => listeners.delete(id); },
  settle(id) { const deferred = Promise.withResolvers(); reads.set(id, deferred); return deferred.promise; },
  async snapshot() { return {running: false, cursor: 2}; },
  async sendPrompt() {},
  async answerQuestion(id, pendingId, answers, form) { submits.push({id, pendingId, answers, form}); },
  close() {},
};
const runtime = createExamRuntime({port, defaultCwd: '.'});
try {
  for (const id of ['a', 'b']) {
    await runtime.dispatch('POST', '/attach', id, {sessionId: id});
    await runtime.dispatch('POST', '/follow', id);
    listeners.get(id)({...question('p'), questions: [{id: 'q', text: id}], form: id});
  }
  // 连接中断，读取活动摘要；新流先恢复待办，人工答复，再释放旧摘要。
  listeners.get('a')({type: 'stream-broken'});
  runtime.pending();
  listeners.get('a')({...question('p'), questions: [{id: 'q', text: '新表单'}], form: 'new'});
  const reply = await runtime.dispatch('POST', '/clarify', 'a', {items: [{item_id: 'p', answers: {q: '回答'}}]});
  assert.equal(reply.code, 200);
  reads.get('a').resolve({phase: 'pending', pending: [{...question('p'), form: 'old'}]});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.pending().items.map(i => [i.session, i.id]), [['b', 'p']]);
  assert.deepEqual(submits, [{id: 'a', pendingId: 'p', answers: {q: '回答'}, form: 'new'}]);
  // 正在对账时撤销另一会话的待办；旧的摘要不得在该会话复活它。
  listeners.get('b')({type: 'stream-broken'});
  runtime.pending();
  listeners.get('b')({type: 'pending-cancelled', pendingId: 'p'});
  reads.get('b').resolve({phase: 'pending', pending: [question('p')]});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.pending().items, []);

  // 读取第一轮的终态后发起第二轮，再投递旧订阅的断线和澄清消息。
  const previous = listeners.get('a');
  reads.get('a').resolve({phase: 'idle', reply: '结束'});
  await new Promise(resolve => setImmediate(resolve));
  const asked = await runtime.dispatch('POST', '/ask', 'a', {defer: true, text: '第二轮'});
  assert.equal(asked.code, 200);
  assert.notEqual(listeners.get('a'), previous);
  listeners.get('a')(question('current'));
  previous({type: 'stream-broken'});
  previous(question('late'));
  assert.deepEqual(runtime.pending().items.map(i => i.id), ['current']);
} finally {
  runtime.close();
}

console.log('session-state-test passed');
