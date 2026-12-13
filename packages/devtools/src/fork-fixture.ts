import { Context } from '@deepseek-ai/cordis';
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl';

/** 测试在 SDK 停止后通过宿主的只读会话数据分叉，复用持久层的前缀共享。 */
export async function forkFixture(root: string, sourceId: string, childId: string): Promise<void> {
  const ctx = new Context();
  try {
    await ctx.plugin(SessionData);
    await ctx.plugin(Persistence, { root });
    const source = await ctx.sessionData.open(SessionId(sourceId), { mode: 'read' });
    const child = await source.fork(SessionId(childId), { at: SessionSeq(source.seq - 1) });
    await child.close();
  } finally {
    await ctx.fiber.dispose();
  }
}
