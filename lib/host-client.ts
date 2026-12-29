import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HostClientLike } from './types.ts';

const execFileAsync = promisify(execFile);

/**
 * Clean adapter over Antigravity's documented local runtime APIs:
 * - `product.v1.ConversationService` (Connect HTTP+JSON over `ANTIGRAVITY_LS_ADDRESS`)
 * - `agentapi` CLI (`ANTIGRAVITY_AGENTAPI_EXE` or `agentapi`)
 */
export class AntigravityHostClient implements HostClientLike {
  readonly env: Record<string, string | undefined>;

  constructor({ env = process.env }: { env?: Record<string, string | undefined> } = {}) {
    this.env = env;
  }

  get lsAddress(): string {
    return this.env.ANTIGRAVITY_LS_ADDRESS || '';
  }

  get csrfToken(): string {
    return this.env.ANTIGRAVITY_CSRF_TOKEN || '';
  }

  isConfigured(): boolean {
    return Boolean(this.lsAddress && this.csrfToken);
  }

  async #callConversationService(method: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.isConfigured()) {
      throw new Error('Antigravity Language Server env (ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN) not set');
    }
    const url = `http://${this.lsAddress}/product.v1.ConversationService/${method}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': this.csrfToken,
      },
      body: JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`ConversationService/${method} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  async createConversation({
    projectId,
    environmentId,
    title,
    model = 'flash',
    tags = [],
    promptText = '',
  }: {
    projectId?: string;
    environmentId?: string;
    title?: string;
    model?: string;
    tags?: string[];
    promptText?: string;
  }): Promise<{ conversationId?: string; id?: string }> {
    const body: Record<string, unknown> = { model };
    if (projectId) body.projectId = projectId;
    if (environmentId) body.environmentId = environmentId;
    if (title) body.title = title;
    if (Array.isArray(tags) && tags.length > 0) body.tags = tags;
    if (promptText) body.prompt = [{ text: promptText }];
    const data = await this.#callConversationService('CreateConversation', body);
    return (data.conversation as { conversationId?: string; id?: string }) || (data as { conversationId?: string; id?: string });
  }

  async getConversation(conversationId: string): Promise<Record<string, unknown>> {
    return this.#callConversationService('GetConversation', { conversationId });
  }

  async listConversations({
    projectId,
    parentConversationId,
    tags,
    includeArchived = false,
    pageSize = 50,
    pageToken,
  }: {
    projectId?: string;
    parentConversationId?: string;
    tags?: string[];
    includeArchived?: boolean;
    pageSize?: number;
    pageToken?: string;
  } = {}): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = { pageSize, includeArchived };
    if (projectId) body.projectId = projectId;
    if (parentConversationId !== undefined) body.parentConversationId = parentConversationId;
    if (Array.isArray(tags) && tags.length > 0) body.tags = tags;
    if (pageToken) body.pageToken = pageToken;
    return this.#callConversationService('ListConversations', body);
  }

  async updateConversation(conversationId: string, annotations: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#callConversationService('UpdateConversation', { conversationId, annotations });
  }

  async deleteConversation(conversationId: string): Promise<Record<string, unknown>> {
    return this.#callConversationService('DeleteConversation', { conversationId });
  }

  async #execAgentApi(args: string[], { projectId }: { projectId?: string } = {}): Promise<Record<string, unknown>> {
    const childEnv: Record<string, string | undefined> = { ...this.env };
    if (projectId) childEnv.ANTIGRAVITY_PROJECT_ID = projectId;
    const exe = this.env.ANTIGRAVITY_AGENTAPI_EXE;
    const file = exe || 'agentapi';
    const fullArgs = exe ? ['agentapi', ...args] : args;
    try {
      const { stdout } = await execFileAsync(file, fullArgs, {
        env: childEnv,
        encoding: 'utf8',
        timeout: 20000,
      });
      const parsed = stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {};
      if (parsed.error) {
        throw new Error(`agentapi ${args[0]} error: ${String(parsed.error)}`);
      }
      return parsed;
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = String(e?.stderr || e?.stdout || e?.message || err).trim().slice(0, 400);
      throw new Error(`agentapi ${args[0]} failed: ${detail}`);
    }
  }

  async sendMessage(
    conversationId: string,
    content: string,
    { title, asUser = false, model, projectId }: { title?: string; asUser?: boolean; model?: string; projectId?: string } = {},
  ): Promise<Record<string, unknown>> {
    const args = ['send-message'];
    if (title) args.push('--title', title);
    if (asUser) {
      args.push('--as-user');
      if (model) args.push('--model', model);
    }
    args.push(conversationId, content);
    return this.#execAgentApi(args, { projectId });
  }

  async getConversationMetadata(conversationId: string): Promise<Record<string, unknown>> {
    return this.#execAgentApi(['get-conversation-metadata', conversationId]);
  }
}
