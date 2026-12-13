import { isChatAgent, recordedChat } from './preset.ts';
import { eventResident } from './memory-records.ts';
import type { Context } from '@deepseek-ai/cordis';
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query';
import type { SessionStateRegistration, SessionStateHandle } from '@deepseek-ai/dsh-session-data';
import type {} from '@deepseek-ai/dsh-workspace';
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction/checkpoint';
import { z } from 'zod';
import { commitFiles, foldHistoryTurn, sessionId, StashError } from '@wahhheee/stash-core';
import type {
  CommitState,
  HistoryEvent,
  HistoryPort,
  HistoryTurn,
  EventWindow,
  WorkspacePort,
} from '@wahhheee/stash-core';
import { foldSession, eventCommits } from './session-memory.ts';
import { digest } from './revision.ts';
import { redact } from './redaction.ts';

export function historyEvent(id: string, event: SessionEvent, inherited: number): HistoryEvent {
  return {
    sessionId: id,
    seq: event.seq,
    timestamp: new Date(event.time).toISOString(),
    kind: event.type,
    text: redact(extractSessionEventText(event)),
    full: redact(JSON.stringify(event)),
    inherited: event.seq < inherited,
    fingerprint: digest(JSON.stringify(event)),
    ...(event.type === 'turn/start' ? { turn: event.data.turn } : {}),
    ...(event.type === 'user/message'
      ? {
          human: event.data.source.kind === 'user',
          ...(isCompactCheckpointSource(event.data.source)
            ? { summary: [...(event.sourceEventSeqs ?? [])] }
            : {}),
        }
      : {}),
  };
}

const turnSchema: z.ZodType<HistoryTurn> = z
  .object({
    turn: z.number().int().nonnegative(),
    from: z.number().int().nonnegative(),
    to: z.number().int().nonnegative(),
    start: z.iso.datetime(),
    end: z.iso.datetime(),
    prompt: z.string().max(120),
    response: z.string().max(240),
    complete: z.boolean(),
  })
  .strict();

export const historyProjection: SessionStateRegistration<'stashHistory', readonly HistoryTurn[]> = {
  key: 'stashHistory',
  stateVersion: 1,
  stateSchema: z.array(turnSchema),
  init: () => [],
  apply: (state, event) =>
    foldHistoryTurn(state, {
      kind: event.type,
      seq: event.seq,
      timestamp: new Date(event.time).toISOString(),
      text:
        event.type === 'user/message' || event.type === 'assistant/message'
          ? redact(extractSessionEventText(event))
          : '',
      ...(event.type === 'turn/start' ? { turn: event.data.turn } : {}),
      ...(event.type === 'user/message' ? { human: event.data.source.kind === 'user' } : {}),
    }),
};

type SessionCut = Pick<Session, 'header' | 'inheritedEventCount'> & {
  events: readonly SessionEvent[];
  turns: () => readonly HistoryTurn[];
  memory: () => CommitState;
};

/** 使用宿主只读观察租约；不恢复 agent，不修改原始日志。 */
export class DshHistory implements HistoryPort, WorkspacePort {
  constructor(
    private readonly ctx: Context,
    private readonly projection: SessionStateHandle<readonly HistoryTurn[]>,
    private readonly memoryProjection?: SessionStateHandle<CommitState>,
  ) {}

  private async inspect<T>(id: string, read: (cut: SessionCut) => T): Promise<T> {
    const observation = await this.ctx.sessionQuery.observeSession(SessionId(sessionId(id)), {
      projectionMode: 'none',
    });
    try {
      const { data, header, inheritedEventCount, cursor } = observation;
      const end = SessionLogOffset(cursor + 1);
      const events = await data.readEvents(undefined, end);
      // 活动会话的状态随日志推进；若读取期间有追加，只折叠租约覆盖的前缀。
      return read({
        header,
        inheritedEventCount,
        events,
        turns: () =>
          data.seq === end
            ? this.projection.stateOf(data)
            : events.reduce(
                historyProjection.apply,
                historyProjection.init(header, inheritedEventCount),
              ),
        memory: () =>
          data.seq === end && this.memoryProjection
            ? this.memoryProjection.stateOf(data)
            : foldSession(events),
      });
    } finally {
      observation[Symbol.dispose]();
    }
  }

  async lineage(
    id: string,
    exact = false,
  ): Promise<{ source: string | null; candidates: string[] } | undefined> {
    const prefix = await this.inspect(id, (session) =>
      session.events.slice(0, session.inheritedEventCount),
    );
    if (!prefix.length) return undefined;
    for (const event of exact ? [] : [...prefix].reverse()) {
      const commit = eventCommits(event).at(-1);
      const source = commit?.sessionId ?? eventResident(event)?.state.session?.id;
      if (source && source !== id) return { source, candidates: [source] };
    }
    const cut = prefix.findLast((e) => e.type !== 'session/end-seed');
    if (!cut) return { source: null, candidates: [] };
    const workspace = await this.forSession(id);
    const candidates: string[] = [];
    for (const candidate of workspace?.sessionIds ?? []) {
      if (candidate === id) continue;
      const matches = await this.inspect(candidate, (session) => {
        const event = session.events[cut.seq];
        return event !== undefined && digest(JSON.stringify(event)) === digest(JSON.stringify(cut));
      });
      if (matches) candidates.push(candidate);
    }
    return { source: candidates.length === 1 ? candidates[0]! : null, candidates };
  }

  private chat(session: SessionCut) {
    const agent = this.ctx.get('agents')?.get(session.header.id);
    return agent ? isChatAgent(agent) : recordedChat(session.header, session.events);
  }

  async memorySnapshot(id: string) {
    return this.inspect(id, (session) => ({
      chat: this.chat(session),
      title: (() => {
        const event = session.events.findLast((event) => event.type === 'session/title');
        return event?.type === 'session/title' ? redact(event.data.title) : '';
      })(),
      started: session.events.some((event) => event.type === 'system/message'),
      files: commitFiles(session.memory()),
    }));
  }

  async get(id: string) {
    const workspace = this.ctx.workspaceRegistry.list().find((w) => w.id === id);
    return workspace
      ? { id: workspace.id, title: workspace.title, sessionIds: [...workspace.sessionIds] }
      : null;
  }

  async forSession(id: string) {
    const workspace = this.ctx.workspaceRegistry
      .list()
      .find((w) => w.sessionIds.includes(SessionId(id)));
    return workspace ? this.get(workspace.id) : null;
  }

  async ids(workspaceId: string) {
    const workspace = await this.get(workspaceId);
    if (!workspace) throw new StashError('STASH_NOT_FOUND', '工作区不存在');
    return workspace.sessionIds;
  }

  async session(id: string) {
    const lineage = await this.lineage(id);
    return this.inspect(id, (session) => {
      const raw = session.events;
      const title = raw.findLast((e) => e.type === 'session/title');
      const events = raw.map((e) => historyEvent(id, e, session.inheritedEventCount));
      const turns = session.turns().map((t) => ({ ...t }));
      return {
        id,
        discoverable: !this.chat(session),
        ...(lineage ? { lineage } : {}),
        title: redact(title?.type === 'session/title' ? title.data.title : id),
        created: new Date(session.header.createdAt).toISOString(),
        events,
        turns,
        memory: Object.fromEntries(commitFiles(session.memory())),
      };
    });
  }

  async read(id: string, window?: EventWindow) {
    return (await this.session(id)).events.filter(
      (e) => !window || (e.seq >= window.from && e.seq <= window.to),
    );
  }

  async reference(id: string, messageId: string) {
    return this.inspect(id, (session) => {
      const event = session.events.find(
        (e) => e.type === 'assistant/message' && e.data.message.id === messageId,
      );
      const turn =
        event &&
        session.turns().find((t) => t.from <= event.seq && t.to >= event.seq && t.complete);
      if (!turn) throw new StashError('STASH_NOT_FOUND', '未找到已完成轮次');
      const title = session.events.findLast((e) => e.type === 'session/title');
      return {
        id,
        title: redact(title?.type === 'session/title' ? title.data.title : id),
        ...turn,
      };
    });
  }
}
