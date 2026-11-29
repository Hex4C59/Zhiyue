export type SkillAction = 'disable' | 'enable' | 'uninstall';

export interface ManagedSkill {
  directory: string;
  name: string;
  description: string;
  enabled: boolean;
  bundled: boolean;
  conflicted: boolean;
  revision: string;
}

export interface SkillSettings {
  count: number;
  items: ManagedSkill[];
  diagnostics: string[];
}

export interface SkillManagementRequest {
  action: SkillAction;
  directory: string;
  revision: string;
}

export interface SkillMoveResult {
  action: SkillAction;
  path: string;
}
