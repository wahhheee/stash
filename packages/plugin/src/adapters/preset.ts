import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';

/** 空白会话可原地切换预设，创建时的会话头不会随之变更。 */
export function recordedChat(header: SessionHeader, events: readonly SessionEvent[]) {
  const selected = events.findLast((event) => event.type === 'agent-preset/selected');
  return (selected?.data.agentPreset ?? header.agentPreset) === 'chat';
}

/** 导入的会话在首轮开始前可能还没有预设记录，以当前实际装配为准。 */
export function isChatAgent(agent: Agent) {
  const presets = agent.ctx.get('agentPresets');
  return (
    (presets?.composedPreset(agent.ctx) ??
      presets?.presetForSession(agent.session) ??
      agent.session.header.agentPreset) === 'chat'
  );
}
