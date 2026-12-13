import { randomUUID } from 'node:crypto';
import {
  StashError,
  sessionMemoryTarget,
  sessionNoteHits,
  parseNote,
  historyTarget,
  resolveSessionId,
  shortBase,
  timeWindow,
  literalText,
  deduplicateHistory,
  historyEnvelope,
  historySessions,
  historyTurns,
  historyEvents,
  historySummaries,
  historySearchResult,
  LiteralHistorySearch,
} from '@wahhheee/stash-core';
import type {
  HistoryEvent,
  HistoryPort,
  HistorySession,
  HistoryVisibility,
  TokenEstimator,
} from '@wahhheee/stash-core';

export interface HistoryInput {
  path: string;
  cursor?: string | undefined;
  query?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  detail?: 'brief' | 'full' | undefined;
  all?: boolean | undefined;
}

/** 每个 agent 独享快照续读状态，避免当前会话新增工具结果导致翻页失效。 */
export class HistoryBrowser {
  private readonly pages = new Map<string, { signature: string; text: string; offset: number }>();

  constructor(
    private readonly port: HistoryPort,
    private readonly workspaceId: string,
    private readonly current: string,
    private readonly meter: TokenEstimator,
    private readonly budget: number,
    private readonly visibility: HistoryVisibility = { discoverable: () => true },
  ) {}

  clearPages(): void {
    this.pages.clear();
  }

  async view(input: HistoryInput): Promise<string> {
    const { cursor, ...args } = input;
    const signature = JSON.stringify(args);
    const previous = cursor ? this.pages.get(cursor) : undefined;
    if (cursor && (!previous || previous.signature !== signature))
      throw new StashError('STASH_STALE_READ', '历史续读标识已失效或参数变化', {
        kind: 'cursor',
        scope: 'history',
      });
    const text = previous?.text ?? (await this.render(input));
    const offset = previous?.offset ?? 0;
    const next = randomUUID();
    let end = text.length;
    const fits = (n: number) =>
      this.meter.estimate(
        historyEnvelope(input.path, text.slice(offset, n), n < text.length ? next : undefined),
      ) <= this.budget;
    if (!fits(end)) {
      let lo = offset,
        hi = end;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(mid)) lo = mid;
        else hi = mid - 1;
      }
      end = lo;
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
      if (end === offset)
        throw new StashError('STASH_BUDGET_EXCEEDED', '历史读取预算不足', {
          kind: 'view-budget',
          scope: 'history',
        });
    }
    if (end < text.length) {
      this.pages.set(next, { signature, text, offset: end });
      if (cursor) this.pages.delete(cursor);
      while (this.pages.size > 8) this.pages.delete(this.pages.keys().next().value!);
    } else if (cursor) this.pages.delete(cursor);
    return historyEnvelope(
      input.path,
      text.slice(offset, end),
      end < text.length ? next : undefined,
    );
  }

  private async render(input: HistoryInput): Promise<string> {
    const memoryTarget = sessionMemoryTarget(input.path, this.current);
    const target = memoryTarget
      ? { id: memoryTarget.id, explicit: memoryTarget.explicit, view: 'turns' as const }
      : historyTarget(input.path, this.current);
    if (!target) throw new StashError('STASH_UNSUPPORTED', '非历史路径', { kind: 'history-path' });
    if (
      memoryTarget &&
      (input.query !== undefined ||
        input.since !== undefined ||
        input.until !== undefined ||
        input.detail !== undefined ||
        input.all !== undefined)
    )
      throw new StashError('STASH_UNSUPPORTED', '会话记忆只支持路径和续读', {
        kind: 'history-options',
      });
    const range = timeWindow(input.since, input.until);
    const query = input.query === undefined ? undefined : literalText(input.query);
    if (query === '')
      throw new StashError('STASH_INVALID_DATA', '查询不能为空', { kind: 'query-empty' });
    if (query && target.view === 'sessions' && !input.since && !input.until && !input.all)
      throw new StashError('STASH_SCOPE_REQUIRED', '请先收窄搜索范围');
    const visible = new Map<string, HistorySession>();
    try {
      const candidates =
        target.explicit || target.id === this.current
          ? [target.id!]
          : new Set([...(await this.port.ids(this.workspaceId)), this.current]);
      for (const id of candidates) {
        if (!target.explicit && !this.visibility.discoverable(id, this.current)) continue;
        if (target.id && target.id !== id && !shortBase(id).startsWith(target.id)) continue;
        const session = await this.port.session(id);
        if (target.explicit || id === this.current || session.discoverable !== false)
          visible.set(id, session);
      }
    } catch {
      throw new StashError(
        query ? 'STASH_SEARCH_FAILED' : 'STASH_HISTORY_UNREADABLE',
        '无法完整读取历史范围',
      );
    }
    // 先排除不可发现的会话，再解析短 ID，避免歧义提示泄露隐藏项。
    const ids = [...visible.keys()];
    const selected = target.id ? [resolveSessionId(target.id, ids)] : ids;
    const sessions = selected.map((id) => visible.get(id)!);
    if (memoryTarget) {
      const files = sessions[0]!.memory ?? {};
      const path = memoryTarget.path;
      if (path === '/' || path === '/notes' || path.endsWith('/'))
        return Object.entries(files)
          .filter(([p]) => path === '/' || p.startsWith(path === '/notes' ? '/notes/' : path))
          .map(
            ([p, content]) =>
              'dsh://session/' +
              sessions[0]!.id +
              p +
              (p.startsWith('/notes/') ? ': ' + String(parseNote(content).fields.description) : ''),
          )
          .join('\n');
      const content = files[path];
      if (content === undefined) throw new StashError('STASH_NOT_FOUND', '会话文件不存在');
      return content;
    }
    if (
      target.window &&
      (!sessions[0]?.events.some((e) => e.seq === target.window!.from) ||
        !sessions[0]?.events.some((e) => e.seq === target.window!.to))
    )
      throw new StashError('STASH_NOT_FOUND', '事件范围不存在', { kind: 'event-not-found' });
    const inRange = (time: string) =>
      Date.parse(time) >= range.from && Date.parse(time) <= range.to;
    const bySession = new Map(
      sessions.map((s) => {
        // 工作区检索面向既往记录；当前还在执行的提问与工具回显不是独立证据。
        const turn = s.turns.at(-1);
        const omitFrom =
          query && target.view === 'sessions' && s.id === this.current && turn && !turn.complete
            ? turn.from
            : Infinity;
        return [
          s.id,
          s.events.filter((e) => {
            if (e.seq >= omitFrom) return false;
            if (target.window && (e.seq < target.window.from || e.seq > target.window.to))
              return false;
            if (target.view === 'summaries' && !e.summary) return false;
            return inRange(e.timestamp);
          }),
        ] as const;
      }),
    );
    if (query) {
      const search = new LiteralHistorySearch<HistoryEvent>({
        read: async (id) => bySession.get(id) ?? [],
      });
      const result = await search.search({
        sessionIds: selected,
        query,
        limit: Number.MAX_SAFE_INTEGER,
      });
      const notes =
        target.view === 'sessions'
          ? sessions
              .filter((s) => inRange(s.created) || s.events.some((e) => inRange(e.timestamp)))
              .flatMap((s) =>
                Object.entries(s.memory ?? {})
                  .filter(
                    ([p, text]) => p.startsWith('/notes/') && literalText(text).includes(query),
                  )
                  .map(([path, content]) => ({ id: s.id, path, content })),
              )
          : [];
      return (
        historySearchResult(
          deduplicateHistory(result.hits),
          result.scannedSessions,
          input.since,
          input.until,
          input.query,
          notes.length,
          target.view === 'sessions',
        ) + (notes.length ? sessionNoteHits(notes) : '')
      );
    }
    if (target.view === 'sessions')
      return historySessions(
        sessions.filter((s) => inRange(s.created) || s.events.some((e) => inRange(e.timestamp))),
        ids,
      );
    const session = sessions[0]!;
    const events = bySession.get(session.id)!;
    if (target.view === 'turns')
      return historyTurns(
        session.id,
        session.turns.filter(
          (t) => Date.parse(t.start) <= range.to && Date.parse(t.end) >= range.from,
        ),
      );
    if (target.view === 'summaries') return historySummaries(events);
    if (!target.window)
      throw new StashError('STASH_NOT_FOUND', '事件范围不存在', { kind: 'event-not-found' });
    if (target.window.from === target.window.to) {
      const turn = session.turns.find(
        (t) => t.from <= target.window!.from && t.to >= target.window!.to,
      );
      if (turn)
        return historyEvents(
          session.events.filter((e) => e.seq >= turn.from && e.seq <= turn.to),
          input.detail === 'full',
        );
    }
    return historyEvents(events, input.detail === 'full');
  }
}
