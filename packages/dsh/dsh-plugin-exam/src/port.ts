// 考生驱动的统一契约。会话状态机只依赖这里定义的接口与事件，不接触任何框架协议。
// DSH 与 NextAgent 各提供一个实现，协议差异全部收敛在实现内部。

/** 归一化后的澄清问题。id 由驱动生成，考官侧回答时按 id 填写文本。 */
export type PortQuestion = {id: string; text: string; options?: string[]; multiSelect?: boolean};

/** 驱动推给状态机的事件。状态机只认这一组，不解析框架原始事件。 */
export type PortEvent =
  | {type: 'question-raised'; pendingId: string; questions: PortQuestion[]; form?: unknown}
  | {type: 'approval-raised'; pendingId: string; toolName: string; reason: string}
  | {type: 'pending-cancelled'; pendingId: string}
  | {type: 'stream-broken'};

/** 考生会话的当前快照，供状态机对账。 */
export type PortSnapshot = {
  running: boolean;
  /** 会话事件游标，用作回合起点标记。 */
  cursor: number;
  /** 空闲时的最后一条回复。 */
  reply?: string;
};

/** 报告统计所需的考生会话事件，字段与 DSH 的 tool/call、tool/result 事件对齐。 */
export type PortTimelineEvent = {seq: number; time: number; type: string; data: any};

/** 考中交互：发题、收事件、回答澄清与审批、对账。 */
export interface SessionPort {
  /** 建立考生会话。返回框架自己的会话标识。 */
  createSession(spec: {title?: string; agentPreset?: string; cwd?: string | null}): Promise<{sessionId: string; workspace?: string | null; title?: string; title_error?: string}>;
  /** 接入已有会话。 */
  attachSession(sessionId: string): Promise<{phase: 'idle' | 'running'; cursor: number; workspace?: string | null}>;
  /** 读取会话快照，发题前后与对账时使用。 */
  snapshot(sessionId: string, signal?: AbortSignal): Promise<PortSnapshot>;
  /** 向会话投递一条文本。requestId 用于框架侧幂等。 */
  sendPrompt(sessionId: string, requestId: string, text: string, signal?: AbortSignal): Promise<void>;
  /** 订阅会话事件。返回取消订阅函数。 */
  subscribe(sessionId: string, sink: (event: PortEvent) => void): () => void;
  /** 事件流断开后用框架查询接口补齐状态。 */
  settle(sessionId: string, cursor: number, timeoutMs: number): Promise<{phase: 'idle' | 'running' | 'pending'; reply?: string; pending?: PortEvent[]}>;
  /** 请求驱动重新投递考官尚未收到的待办。 */
  recoverPending?(sessionId: string): void;
  /** 回答一条澄清待办。answers 按问题 id 给出文本。 */
  answerQuestion(sessionId: string, pendingId: string, answers: Record<string, string>, form?: unknown): Promise<void>;
  /** 回答一条审批待办。 */
  answerApproval(sessionId: string, pendingId: string, decision: 'allow' | 'reject'): Promise<void>;
  /** 释放连接资源。 */
  close(): void;
}

/** 考后取证：为报告统计提供考生会话的事件时间线。 */
export interface RecordPort {
  /** 拉取游标之后的全部会话事件，按 seq 升序。 */
  timeline(sessionId: string, after: number, signal?: AbortSignal): Promise<PortTimelineEvent[]>;
}

export type CandidatePort = SessionPort & RecordPort;
