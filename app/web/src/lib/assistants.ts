import path from 'node:path';
import { ChatService, dynamicTools } from './chat.js';
import type { SkillManagementRequest, SkillMoveResult } from '../../shared/skills.js';
import { runCli, resolvePython } from './python.js';
import { statusError } from './errors.js';
import type { ChatEvent, ChatModel, ChatServiceOptions, ChatStatusSnapshot } from './chat.js';
import { PiClient } from './pi.js';
import type { ThinkingLevel } from '../../shared/thinking.js';
import type { CompactionPatch, PiSettingsInfo } from './pi.js';

export interface AssistantServiceOptions {
  root: string;
  stateDir: string;
  library: ChatServiceOptions['library'];
  jobs: ChatServiceOptions['jobs'];
  emit: (event: ChatEvent) => unknown;
  extract: ChatServiceOptions['extract'];
  searchPdfText?: ChatServiceOptions['searchPdfText'];
  pdfOutline?: ChatServiceOptions['pdfOutline'];
  renderPage?: ChatServiceOptions['renderPage'];
  /** 读取已完成中文译本；由 createApp 用延迟闭包绑定 PdfTranslationService。 */
  readPaperTranslation?: ChatServiceOptions['readPaperTranslation'];
  /** 按上传编号查本次附件；导入工具只接受当前会话已上传的文件。 */
  findAttachment?: ChatServiceOptions['findAttachment'];
  /** 查缺 DOI 文献的出版候选，与阅读页共用同一查询。 */
  findPaperDoi?: ChatServiceOptions['findPaperDoi'];
  /** 写入用户确认的候选。 */
  applyPaperDoi?: ChatServiceOptions['applyPaperDoi'];
  piClient?: PiClient;
}

export interface AssistantSnapshot {
  defaultProvider: 'pi';
  agents: { pi: ChatStatusSnapshot & { models: ChatModel[] } };
  models: ChatModel[];
}

export class AssistantService extends ChatService {
  readonly pi: PiClient;
  private skillQueue: Promise<void> = Promise.resolve();

  constructor(options: AssistantServiceOptions) {
    const client = options.piClient ?? new PiClient({ root: options.root, stateDir: options.stateDir });
    super({
      ...options,
      client,
      stateDir: path.join(options.stateDir, 'pi'),
      // 技能注册表、read_skill 与 /skill:名称 共用 PiClient 的同一份扫描结果。
      skills: client.skills,
      readSkill: (name, file) => client.readSkill(name, file),
      compact: (chatId, instructions) => this.compactThread(chatId, instructions),
      emit: (event) => options.emit(event.type === 'status' && event.status
        ? { type: 'status', agents: { pi: { ...(event.status as ChatStatusSnapshot), models: event.models as ChatModel[] } } }
        : event),
    });
    this.pi = client;
    client.toolDefinitions = dynamicTools;
    client.instructions = this.instructions();
  }

  snapshot(): AssistantSnapshot {
    return {
      defaultProvider: 'pi',
      agents: { pi: { ...this.status(), models: this.models } },
      models: this.models,
    };
  }

  override async connect(): Promise<AssistantSnapshot & ChatStatusSnapshot> {
    const result = await super.connect();
    return { ...result, ...this.snapshot() };
  }

  async settings(): Promise<PiSettingsInfo> {
    await this.connect();
    return this.pi.settingsInfo();
  }

  async saveKey(provider: string, key: string): Promise<PiSettingsInfo> {
    await this.connect();
    await this.pi.saveProviderKey(provider, key);
    await this.connect();
    return this.pi.settingsInfo();
  }

  async removeKey(provider: string): Promise<PiSettingsInfo> {
    await this.connect();
    await this.pi.removeProviderKey(provider);
    await this.connect();
    return this.pi.settingsInfo();
  }

  async setDefaultModel(model: string): Promise<PiSettingsInfo> {
    await this.connect();
    await this.pi.setDefaultModel(model);
    await this.connect();
    return this.pi.settingsInfo();
  }

  async setThinking(level: ThinkingLevel, model?: string): Promise<PiSettingsInfo> {
    await this.connect();
    const settings = await this.pi.setThinking(level, model);
    await this.connect();
    return settings;
  }

  async setCompaction(values: CompactionPatch): Promise<PiSettingsInfo> {
    await this.connect();
    return this.pi.setCompaction(values);
  }

  private queueSkillOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.skillQueue.then(operation);
    this.skillQueue = result.then(() => {}, () => {});
    return result;
  }

  reloadSkills(): Promise<PiSettingsInfo> {
    return this.queueSkillOperation(async () => {
      await this.connect();
      this.pi.refreshSkills();
      return this.pi.settingsInfo();
    });
  }

  manageSkill({ action, directory, revision }: SkillManagementRequest): Promise<{
    settings: PiSettingsInfo; trashPath?: string;
  }> {
    return this.queueSkillOperation(async () => {
      await this.connect();
      if (!this.pi.skills.reload()) throw statusError('无法扫描技能目录，请刷新后核对。', 409);
      const item = this.pi.skills.settings().items.find((skill) => skill.directory === directory);
      if (!item) throw statusError('技能已移走或不存在，请刷新后核对。', 404);
      if (item.bundled) throw statusError('随包技能不能停用或卸载。', 409);
      if (item.conflicted) throw statusError('技能存在重名，请解决冲突后重新扫描。', 409);
      if (item.revision !== revision || (action !== 'uninstall' && item.enabled !== (action === 'disable'))) {
        throw statusError('技能说明或状态已变更，请刷新后核对。', 409);
      }
      const result = await runCli<SkillMoveResult>({
        root: this.root, python: resolvePython(),
        args: ['manage-skill', `--action=${action}`, `--directory=${directory}`, `--revision=${revision}`],
      });
      this.pi.refreshSkills();
      return { settings: await this.pi.settingsInfo(), ...(action === 'uninstall' ? { trashPath: result.path } : {}) };
    });
  }

  reloadConfiguration(): Promise<AssistantSnapshot & ChatStatusSnapshot> {
    return this.queueSkillOperation(async () => {
      await this.pi.reloadConfiguration();
      return this.connect();
    });
  }

  /** `/compact`：把压缩请求交给已载入的 Pi 会话；未开始的会话先报错。 */
  async compactThread(
    chatId: string, instructions?: string,
  ): Promise<{ tokensBefore: number; estimatedTokensAfter?: number }> {
    const chat = this.get(chatId);
    if (!chat.threadId) throw statusError('当前会话还没有上下文，先提问再压缩。', 409);
    return await this.pi.request<{ tokensBefore: number; estimatedTokensAfter?: number }>('thread/compact', {
      threadId: chat.threadId, ...(instructions ? { instructions } : {}),
    }, 120000);
  }
}
