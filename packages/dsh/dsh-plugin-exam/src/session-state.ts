import type {PortEvent, SessionPort, PortQuestion} from './port.ts';
import type {PlannedQuestion} from './report.ts';

type Context = Omit<PlannedQuestion, 'text'> | null;
type Ticket = {turn: number; revision: number; id: string};
type Pending = {kind: 'question' | 'approval'; eventId: string; context: Context;
  questions?: PortQuestion[]; toolName?: string; reason?: string; form?: unknown};
type Summary = Awaited<ReturnType<SessionPort['settle']>>;
type Event =
  | {type: 'turn'; phase: string}
  | {type: 'phase'; phase: string}
  | {type: 'stream'; turn: number; event: PortEvent; context: Context}
  | {type: 'read-start'; ticket: Ticket}
  | {type: 'summary'; ticket: Ticket; result: Summary; context: Context}
  | {type: 'answer-start'; ticket: Ticket; pendingId: string}
  | {type: 'answer-end'; ticket: Ticket; pendingId: string; success: boolean}
  | {type: 'restore-context'; current: Context; previous: Context};
type Effect = 'query' | 'submit-answer' | 'recover-pending' | 'complete' | 'answer-accepted';

export function initialSession(phase: string) {
  return {phase, turn: 0, revision: 0, readId: undefined as string | undefined, pending: [] as Pending[], recovering: false,
    answers: new Map<string, string>(), retired: new Set<string>()};
}
type State = ReturnType<typeof initialSession>;

export function reduceSession(state: State, event: Event): {state: State; effects: Effect[]} {
  const effects: Effect[] = [];
  switch (event.type) {
    case 'turn':
      return {state: {...initialSession(event.phase), turn: state.turn + 1}, effects};
    case 'phase':
      return {state: {...state, phase: event.phase}, effects};
    case 'restore-context':
      return {state: {...state, pending: state.pending.map(p => p.context === event.current ? {...p, context: event.previous} : p)}, effects};
    case 'read-start':
      if (event.ticket.turn !== state.turn) break;
      effects.push('query');
      return {state: {...state, readId: event.ticket.id}, effects};
    case 'summary': {
      if (state.readId !== event.ticket.id) break;
      if (event.ticket.turn !== state.turn || event.ticket.revision !== state.revision) break;
      state = {...state, readId: undefined};
      if (event.result.phase === 'idle') {
        // 正在提交的人工答复可能推进下一问。
        if (state.answers.size) break;
        effects.push('complete');
        state = {...state, pending: [], phase: 'idle', recovering: false};
      } else if (event.result.phase === 'pending') {
        for (const item of event.result.pending ?? []) {
          state = reduceSession(state, {type: 'stream', turn: state.turn, event: item, context: event.context}).state;
        }
        if (!state.pending.length && !event.result.pending?.length) {
          effects.push('recover-pending');
          state = {...state, recovering: true};
        }
      }
      break;
    }
    case 'stream': {
      if (event.turn !== state.turn || state.phase === 'idle' || state.phase === 'none') break;
      const input = event.event;
      const revision = state.revision + 1;
      if (input.type === 'stream-broken') {
        state = {...state, phase: 'running', pending: [], recovering: true, revision};
      } else if (input.type === 'pending-cancelled') {
        const pending = state.pending.filter(p => p.eventId !== input.pendingId);
        state = {...state, pending, phase: pending.length ? 'pending' : 'running', revision,
          retired: new Set(state.retired).add(input.pendingId)};
      } else if (!state.retired.has(input.pendingId)) {
        const details = input.type === 'question-raised'
          ? {kind: 'question' as const, questions: input.questions, form: input.form}
          : {kind: 'approval' as const, toolName: input.toolName, reason: input.reason};
        const item = {...details, eventId: input.pendingId, context: event.context};
        const exists = state.pending.some(p => p.eventId === item.eventId);
        const pending = exists ? state.pending.map(p => p.eventId === item.eventId ? item : p) : [...state.pending, item];
        state = {...state, pending, phase: 'pending', recovering: false, revision};
      }
      break;
    }
    case 'answer-start': {
      if (event.ticket.turn !== state.turn || state.answers.has(event.pendingId)) break;
      if (!state.pending.some(p => p.eventId === event.pendingId)) break;
      effects.push('submit-answer');
      state = {...state, revision: state.revision + 1, answers: new Map(state.answers).set(event.pendingId, event.ticket.id)};
      break;
    }
    case 'answer-end': {
      if (event.ticket.turn !== state.turn || state.answers.get(event.pendingId) !== event.ticket.id) break;
      const answers = new Map(state.answers);
      answers.delete(event.pendingId);
      state = {...state, answers, revision: state.revision + 1};
      if (event.success) {
        const pending = state.pending.filter(p => p.eventId !== event.pendingId);
        effects.push('answer-accepted');
        state = {...state, pending, phase: pending.length ? 'pending' : 'running',
          retired: new Set(state.retired).add(event.pendingId)};
      }
      break;
    }
  }
  return {state, effects};
}
