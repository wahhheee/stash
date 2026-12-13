import type { DiffBlockProps } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { vi } from 'vitest';

// 宿主的 /client 入口是浏览器模块注册脚本，组件测试直接加载对应源码。
vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', async () => ({
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/Input.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/Menu.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/Modal.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/ReferenceIcon.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedTabs.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/Switch.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/Tooltip.tsx')),
  ...(await import('@deepseek-ai/dsh-client-ui-primitives/src/client/icons/index.tsx')),
  DiffBlock: ({ diffs }: DiffBlockProps) => <pre>{JSON.stringify(diffs)}</pre>,
}));
