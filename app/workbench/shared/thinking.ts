export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];

/** 模型当前生效的设置及它实际开放的推理档位。 */
export interface ModelThinking {
  level: ThinkingLevel;
  available: ThinkingLevel[];
}

/** 助手提交一轮提问或技能时选定的模型参数。 */
export interface TurnModelOptions {
  model?: string;
  thinkingLevel?: ThinkingLevel;
}
