import { z } from 'zod';
import {
  AgentError,
  emptyUsage,
  type ModelConfig,
  type ModelInfo,
  type Usage,
} from '../shared/types';

type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

type RequestSettings = {
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
  budgetUSD: number;
  maxCalls: number;
  mode: ModelConfig['mode'];
};

type CachedModel = {
  info: ModelInfo;
  promptPrice: number | null;
  completionPrice: number | null;
};

const API_BASE = 'https://openrouter.ai/api/v1';
const MAX_INPUT_CHARS = 48_000;
const MAX_SCHEMA_CHARS = 40_000;
const MAX_RESPONSE_CHARS = 80_000;
const MAX_MODEL_COUNT = 1_500;
const EPSILON = 0.000000001;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nonNegativeNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function safePriceString(value: unknown): string {
  const price = nonNegativeNumber(value);
  return price === null ? '0' : String(price);
}

function limitedString(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : fallback;
}

function messageTextLength(messages: ChatMessage[]): number {
  return messages.reduce((total, message) => total + message.content.length, 0);
}

function hasStructuredOutputSupport(info: ModelInfo): boolean {
  return info.supported_parameters.some((parameter) =>
    parameter === 'structured_outputs' || parameter === 'response_format',
  );
}

function schemaName(schema: Record<string, unknown>): string {
  const title = typeof schema.title === 'string' ? schema.title : 'browser_agent_response';
  const normalized = title.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return normalized.length > 0 ? normalized : 'browser_agent_response';
}

function normalizeSchema(schema: Record<string, unknown>): Record<string, unknown> {
  let encoded: string;
  try {
    encoded = JSON.stringify(schema);
  } catch {
    throw new AgentError('INVALID_SCHEMA', '结构化响应规则无效。');
  }
  if (encoded === undefined || encoded.length === 0 || encoded.length > MAX_SCHEMA_CHARS) {
    throw new AgentError('INVALID_SCHEMA', '结构化响应规则无效或过大。');
  }
  try {
    const parsed: unknown = JSON.parse(encoded);
    if (!isRecord(parsed)) throw new Error('schema is not an object');
    return parsed;
  } catch {
    throw new AgentError('INVALID_SCHEMA', '结构化响应规则无效。');
  }
}

/**
 * Converts the deliberately small JSON Schema subset used by this extension to
 * Zod. This validates every parsed response even when a provider cannot honour
 * JSON Schema response_format.
 */
function zodFromJsonSchema(schema: Record<string, unknown>): z.ZodTypeAny {
  const anyOf = Array.isArray(schema.anyOf) ? schema.anyOf.filter(isRecord) : [];
  const oneOf = Array.isArray(schema.oneOf) ? schema.oneOf.filter(isRecord) : [];
  const alternatives = anyOf.length > 0 ? anyOf : oneOf;
  if (alternatives.length > 0) {
    const validators = alternatives.map(zodFromJsonSchema);
    return z.unknown().superRefine((value, context) => {
      if (!validators.some((validator) => validator.safeParse(value).success)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: '不符合允许的结构。' });
      }
    });
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    const constant = schema.const;
    return z.unknown().superRefine((value, context) => {
      if (JSON.stringify(value) !== JSON.stringify(constant)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: '不符合固定值。' });
      }
    });
  }

  if (Array.isArray(schema.enum)) {
    const options = schema.enum;
    return z.unknown().superRefine((value, context) => {
      if (!options.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: '不在允许的枚举中。' });
      }
    });
  }

  const type = schema.type;
  if (type === 'object') {
    const sourceProperties = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((value): value is string => typeof value === 'string')
        : [],
    );
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, propertySchema] of Object.entries(sourceProperties)) {
      const validator = isRecord(propertySchema) ? zodFromJsonSchema(propertySchema) : z.unknown();
      shape[key] = required.has(key) ? validator : validator.optional();
    }
    // The schemas supplied by Planner are closed. Keep this conservative for any
    // future caller as well: unrecognised fields are never accepted silently.
    return z.object(shape).strict();
  }

  if (type === 'array') {
    const itemSchema = isRecord(schema.items) ? zodFromJsonSchema(schema.items) : z.unknown();
    let validator: z.ZodTypeAny = z.array(itemSchema);
    if (typeof schema.minItems === 'number' && Number.isInteger(schema.minItems) && schema.minItems >= 0) {
      validator = (validator as z.ZodArray<z.ZodTypeAny>).min(schema.minItems);
    }
    if (typeof schema.maxItems === 'number' && Number.isInteger(schema.maxItems) && schema.maxItems >= 0) {
      validator = (validator as z.ZodArray<z.ZodTypeAny>).max(schema.maxItems);
    }
    return validator;
  }

  if (type === 'string') {
    let validator = z.string();
    if (typeof schema.minLength === 'number' && Number.isInteger(schema.minLength) && schema.minLength >= 0) {
      validator = validator.min(schema.minLength);
    }
    if (typeof schema.maxLength === 'number' && Number.isInteger(schema.maxLength) && schema.maxLength >= 0) {
      validator = validator.max(schema.maxLength);
    }
    if (typeof schema.pattern === 'string' && schema.pattern.length <= 300) {
      try {
        validator = validator.regex(new RegExp(schema.pattern));
      } catch {
        throw new AgentError('INVALID_SCHEMA', '结构化响应规则包含无效模式。');
      }
    }
    return validator;
  }

  if (type === 'integer') {
    let validator = z.number().int();
    if (typeof schema.minimum === 'number') validator = validator.min(schema.minimum);
    if (typeof schema.maximum === 'number') validator = validator.max(schema.maximum);
    return validator;
  }

  if (type === 'number') {
    let validator = z.number();
    if (typeof schema.minimum === 'number') validator = validator.min(schema.minimum);
    if (typeof schema.maximum === 'number') validator = validator.max(schema.maximum);
    return validator;
  }

  if (type === 'boolean') return z.boolean();
  if (type === 'null') return z.null();

  throw new AgentError('INVALID_SCHEMA', '结构化响应规则包含不支持的类型。');
}

function parseCompleteJson(content: string): unknown {
  const trimmed = content.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_RESPONSE_CHARS) {
    throw new AgentError('INVALID_MODEL_RESPONSE', '模型没有返回可验证的结构化结果。', 'NOT_APPLIED');
  }
  // Do not extract a JSON-looking fragment from prose or Markdown. Only one
  // complete JSON document is accepted.
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    throw new AgentError('INVALID_MODEL_RESPONSE', '模型没有返回完整的 JSON 结果。', 'NOT_APPLIED');
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    throw new AgentError('INVALID_MODEL_RESPONSE', '模型返回的 JSON 无法验证。', 'NOT_APPLIED');
  }
}

function safeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** OpenRouter HTTP client. It never persists, logs, or returns the API key. */
export class OpenRouterClient {
  private readonly models = new Map<string, CachedModel>();
  private readonly usage: Usage;

  public constructor(
    private readonly config: ModelConfig,
    usage?: Usage,
  ) {
    // When Runtime supplies Usage this preserves the same mutable object. A
    // private default still enforces budgets for direct callers.
    this.usage = usage ?? emptyUsage();
  }

  /** Returns real OpenRouter catalogue entries and caches their capability/pricing metadata. */
  public async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const settings = this.validateBaseSettings();
    const payload = await this.requestJson(`${API_BASE}/models`, {
      method: 'GET',
      headers: this.headers(settings.apiKey),
    }, settings.timeoutMs, signal);

    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new AgentError('INVALID_PROVIDER_RESPONSE', '模型目录返回格式无效，请稍后重试。', 'NOT_APPLIED', true);
    }

    const models: ModelInfo[] = [];
    this.models.clear();
    for (const rawModel of payload.data.slice(0, MAX_MODEL_COUNT)) {
      if (!isRecord(rawModel) || typeof rawModel.id !== 'string' || rawModel.id.trim() === '') continue;
      const rawPricing = isRecord(rawModel.pricing) ? rawModel.pricing : {};
      const info: ModelInfo = {
        id: rawModel.id.trim().slice(0, 300),
        name: limitedString(rawModel.name, rawModel.id.trim(), 300),
        context_length: Math.max(0, Math.floor(nonNegativeNumber(rawModel.context_length) ?? 0)),
        supported_parameters: Array.isArray(rawModel.supported_parameters)
          ? rawModel.supported_parameters
              .filter((parameter): parameter is string => typeof parameter === 'string')
              .map((parameter) => parameter.slice(0, 100))
              .slice(0, 100)
          : [],
        pricing: {
          prompt: safePriceString(rawPricing.prompt),
          completion: safePriceString(rawPricing.completion),
          ...(rawPricing.request === undefined ? {} : { request: safePriceString(rawPricing.request) }),
        },
      };
      if(isRecord(rawModel.reasoning)){info.reasoning={mandatory:rawModel.reasoning.mandatory===true,supported_efforts:Array.isArray(rawModel.reasoning.supported_efforts)?rawModel.reasoning.supported_efforts.filter((x):x is string=>typeof x==='string'):undefined};}
      const cached: CachedModel = {
        info,
        promptPrice: nonNegativeNumber(rawPricing.prompt),
        completionPrice: nonNegativeNumber(rawPricing.completion),
      };
      models.push(info);
      this.models.set(info.id, cached);
    }
    if (models.length === 0) {
      throw new AgentError('NO_MODELS_AVAILABLE', '未获取到可用模型，请检查账户权限后重试。', 'NOT_APPLIED', true);
    }
    return models;
  }

  /** Verifies authenticated /key access and one budgeted minimal completion; catalogue alone is public. */
  public async testConnection(signal?: AbortSignal): Promise<string> {
    const settings=this.validateBaseSettings();
    await this.requestJson(`${API_BASE}/key`,{method:'GET',headers:this.headers(settings.apiKey)},settings.timeoutMs,signal);
    const models = await this.listModels(signal);
    const selected = this.config.model.trim();
    if (selected !== '' && !models.some((model) => model.id === selected)) {
      throw new AgentError('MODEL_NOT_AVAILABLE', '所选模型不在当前账户可见的模型目录中。');
    }
    if(!selected)return '鉴权通过；请选择模型后验证实际调用。';
    const test=await this.structured<{ok:boolean}>({title:'connection_test',type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false},[{role:'system',content:'只返回JSON: {"ok":true}。'},{role:'user',content:'验证连接，不包含页面内容。'}],signal);
    if(!test.ok)throw new AgentError('MODEL_TEST_FAILED','模型调用未通过连接测试。');
    return '鉴权与所选模型实际调用通过。密钥仅保存在浏览器会话。';
  }

  /**
   * Makes exactly one completion request. Strict mode uses OpenRouter's JSON
   * Schema response format; validated mode deliberately uses a full-JSON parser
   * plus a locally compiled Zod validator for models without schema support.
   */
  public async structured<T>(
    schema: Record<string, unknown>,
    messages: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<T> {
    const settings = this.validateCompletionSettings(messages);
    const normalizedSchema = normalizeSchema(schema);
    const validator = zodFromJsonSchema(normalizedSchema);
    let cachedModel = this.models.get(settings.model);
    if (!cachedModel) {
      // UI catalogue loading may occur on a different short-lived client
      // instance. Refreshing metadata here sends no page data and is required
      // for a sound price/capability decision before the one completion call.
      await this.listModels(signal);
      cachedModel = this.models.get(settings.model);
    }
    if (!cachedModel || cachedModel.promptPrice === null || cachedModel.completionPrice === null) {
      throw new AgentError('MODEL_METADATA_REQUIRED', '请先刷新模型目录，再开始任务以完成预算校验。');
    }
    if (cachedModel.info.context_length > 0
      && messageTextLength(messages) + settings.maxOutputTokens > cachedModel.info.context_length) {
      throw new AgentError('INPUT_TOO_LARGE', '页面信息和最大输出超过所选模型的上下文范围。');
    }

    const useStrictSchema = settings.mode === 'strict'
      || (settings.mode === 'auto' && (!cachedModel || hasStructuredOutputSupport(cachedModel.info)));
    if (settings.mode === 'strict' && !hasStructuredOutputSupport(cachedModel.info)) {
      throw new AgentError('MODEL_CAPABILITY', '所选模型未声明支持结构化输出，请更换模型或选择验证模式。');
    }

    const reservation = this.reserveBudget(settings, cachedModel, messages, normalizedSchema);
    let payload: unknown;
    try {
      const body: Record<string, unknown> = {
        model: settings.model,
        messages: useStrictSchema ? messages : [
          {
            role: 'system',
            content: '只返回一个完整 JSON 文档。不要使用 Markdown、代码围栏、解释文字或额外字段。',
          },
          ...messages,
        ],
        max_completion_tokens: settings.maxOutputTokens,
      };
      if (useStrictSchema) {
        body.response_format = {
          type: 'json_schema',
          json_schema: {
            name: schemaName(normalizedSchema),
            strict: true,
            schema: normalizedSchema,
          },
        };
        body.provider = { require_parameters: true };
      }
      const reasoning=cachedModel.info.reasoning;
      if(reasoning?.supported_efforts?.length){const efforts=reasoning.supported_efforts;if(!reasoning.mandatory&&efforts.includes('none'))body.reasoning={effort:'none',exclude:true};else{const lowest=[...efforts].reverse().find(e=>e!=='none');if(lowest)body.reasoning={effort:lowest,exclude:true};}}
      body.provider={...(body.provider as object??{}),data_collection:'deny',max_price:{prompt:cachedModel.promptPrice*1_000_000,completion:cachedModel.completionPrice*1_000_000,request:Number(cachedModel.info.pricing.request??0)}};

      payload = await this.requestJson(`${API_BASE}/chat/completions`, {
        method: 'POST',
        headers: this.headers(settings.apiKey),
        body: JSON.stringify(body),
      }, settings.timeoutMs, signal);
    } catch(e) {
      // A timed-out or rejected dispatched request may still have incurred cost.
      this.usage.costUSD += reservation;
      throw e;
    } finally {
      this.usage.reservedUSD = Math.max(0, this.usage.reservedUSD - reservation);
    }

    this.recordUsage(payload, cachedModel, reservation);
    const content = this.completionContent(payload);
    const parsed = parseCompleteJson(content);
    const validation = validator.safeParse(parsed);
    if (!validation.success) {
      throw new AgentError('INVALID_MODEL_RESPONSE', '模型返回的结构不符合受控格式，请重新规划。', 'NOT_APPLIED');
    }
    return validation.data as T;
  }

  private validateBaseSettings(): Pick<RequestSettings, 'apiKey' | 'timeoutMs'> {
    const apiKey = this.config.apiKey.trim();
    if (!this.config.consent) {
      throw new AgentError('CONSENT_REQUIRED', '请先确认允许将已过滤的页面信息发送给模型。');
    }
    if (apiKey.length === 0 || apiKey.length > 500) {
      throw new AgentError('API_KEY_REQUIRED', '请在当前会话中填写 OpenRouter API Key。');
    }
    if (!Number.isInteger(this.config.timeoutMs) || this.config.timeoutMs < 5_000 || this.config.timeoutMs > 120_000) {
      throw new AgentError('INVALID_CONFIG', '请求超时必须介于 5 至 120 秒。');
    }
    return { apiKey, timeoutMs: this.config.timeoutMs };
  }

  private validateCompletionSettings(messages: ChatMessage[]): RequestSettings {
    const base = this.validateBaseSettings();
    const model = this.config.model.trim();
    if (model.length === 0 || model.length > 300) {
      throw new AgentError('INVALID_CONFIG', '请选择一个模型。');
    }
    if (!Number.isInteger(this.config.maxOutputTokens)
      || this.config.maxOutputTokens < 64
      || this.config.maxOutputTokens > 16_000) {
      throw new AgentError('INVALID_CONFIG', '最大输出令牌数必须介于 64 和 16000 之间。');
    }
    if (!Number.isFinite(this.config.budgetUSD) || this.config.budgetUSD <= 0 || this.config.budgetUSD > 100) {
      throw new AgentError('INVALID_CONFIG', '本次任务预算必须大于 0 且不超过 100 美元。');
    }
    if (!Number.isInteger(this.config.maxCalls) || this.config.maxCalls < 1 || this.config.maxCalls > 20) {
      throw new AgentError('INVALID_CONFIG', '单个任务的模型调用次数必须介于 1 和 20 次。');
    }
    if (!['auto', 'strict', 'validated'].includes(this.config.mode)) {
      throw new AgentError('INVALID_CONFIG', '结构化输出模式无效。');
    }
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 12) {
      throw new AgentError('INVALID_REQUEST', '模型消息数量无效。');
    }
    for (const message of messages) {
      if (!message || !['system', 'user', 'assistant'].includes(message.role)
        || typeof message.content !== 'string' || message.content.length === 0) {
        throw new AgentError('INVALID_REQUEST', '模型消息格式无效。');
      }
    }
    if (messageTextLength(messages) > MAX_INPUT_CHARS) {
      throw new AgentError('INPUT_TOO_LARGE', '页面信息过多，已停止发送给模型。请缩小任务范围后重试。');
    }
    return {
      ...base,
      model,
      maxOutputTokens: this.config.maxOutputTokens,
      budgetUSD: this.config.budgetUSD,
      maxCalls: this.config.maxCalls,
      mode: this.config.mode,
    };
  }

  private reserveBudget(settings: RequestSettings, model: CachedModel, messages: ChatMessage[], schema:Record<string,unknown>): number {
    if
 (this.usage && this.usage.calls >= settings.maxCalls) {
      throw new AgentError('CALL_LIMIT_REACHED', '已达到本次任务的模型调用上限。');
    }
    const promptPrice = model.promptPrice;
    const completionPrice = model.completionPrice;
    if (promptPrice === null || completionPrice === null) {
      throw new AgentError('MODEL_METADATA_REQUIRED', '所选模型缺少可验证的价格信息。');
    }

    // Character count is intentionally an upper bound for tokens. This avoids
    // relying on an optimistic tokenizer estimate before a paid request.
    const promptTokenUpperBound = new TextEncoder().encode(JSON.stringify(messages)+JSON.stringify(schema)).byteLength + 1024;
    const reservation = (promptTokenUpperBound * promptPrice) + (settings.maxOutputTokens * completionPrice) + Number(model.info.pricing.request??0);
    if (!Number.isFinite(reservation) || reservation < 0) {
      throw new AgentError('INVALID_CONFIG', '无法根据模型价格计算预算。');
    }
    const used = this.usage?.costUSD ?? 0;
    const alreadyReserved = this.usage?.reservedUSD ?? 0;
    if (used + alreadyReserved + reservation > settings.budgetUSD + EPSILON) {
      throw new AgentError('BUDGET_EXCEEDED', '剩余任务预算不足以安全完成本次模型调用。');
    }
    if (this.usage) {
      this.usage.reservedUSD += reservation;
      // A dispatched request counts even if the provider later times out; no
      // hidden retry can exceed the caller-selected call limit.
      this.usage.calls += 1;
    }
    return reservation;
  }

  private recordUsage(payload: unknown, model: CachedModel, reservation: number): void {
    if (!this.usage) return;
    const rawUsage = isRecord(payload) && isRecord(payload.usage) ? payload.usage : undefined;
    const promptTokens = rawUsage ? safeInteger(rawUsage.prompt_tokens) : null;
    const completionTokens = rawUsage ? safeInteger(rawUsage.completion_tokens) : null;
    const hasReportedTokens = promptTokens !== null && completionTokens !== null;

    if (hasReportedTokens) {
      this.usage.promptTokens += promptTokens;
      this.usage.completionTokens += completionTokens;
    }

    const reportedCost=rawUsage?nonNegativeNumber(rawUsage.cost):null;
    const actualCost = reportedCost!==null?reportedCost:hasReportedTokens && model.promptPrice !== null && model.completionPrice !== null
      ? (promptTokens * model.promptPrice) + (completionTokens * model.completionPrice) + Number(model.info.pricing.request??0)
      : reservation;
    // Keep accounting conservative if a malformed provider response omits usage.
    this.usage.costUSD += Math.max(0, actualCost);
  }

  private completionContent(payload: unknown): string {
    if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
      throw new AgentError('INVALID_PROVIDER_RESPONSE', '模型服务没有返回可用结果。', 'NOT_APPLIED', true);
    }
    const choice = payload.choices[0];
    if(isRecord(choice) && choice.finish_reason==='length')throw new AgentError('OUTPUT_LIMIT','模型输出达到Token上限，结果未执行；请提高上限或简化任务。');
    if (!isRecord(choice) || !isRecord(choice.message) || typeof choice.message.content !== 'string') {
      throw new AgentError('INVALID_PROVIDER_RESPONSE', '模型服务没有返回可验证的文本结果。', 'NOT_APPLIED', true);
    }
    return choice.message.content;
  }

  private headers(apiKey: string): HeadersInit {
    return {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<unknown> {
    if (externalSignal?.aborted) {
      throw new AgentError('CANCELLED', '请求已取消。', 'NOT_APPLIED');
    }

    const controller = new AbortController();
    let timedOut = false;
    const abortFromCaller = () => controller.abort();
    externalSignal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      let response: Response;
      try {
        response = await fetch(url, { ...init, signal: controller.signal });
      } catch {
        if (externalSignal?.aborted) {
          throw new AgentError('CANCELLED', '请求已取消。', 'NOT_APPLIED');
        }
        if (timedOut) {
          throw new AgentError('TIMEOUT', '模型服务响应超时，请稍后重试。', 'NOT_APPLIED', true);
        }
        throw new AgentError('NETWORK_ERROR', '无法连接模型服务，请检查网络后重试。', 'NOT_APPLIED', true);
      }

      if (!response.ok) throw this.httpError(response.status);
      let text: string;
      try {
        text = await response.text();
      } catch {
        if (externalSignal?.aborted) {
          throw new AgentError('CANCELLED', '请求已取消。', 'NOT_APPLIED');
        }
        if (timedOut) {
          throw new AgentError('TIMEOUT', '模型服务响应超时，请稍后重试。', 'NOT_APPLIED', true);
        }
        throw new AgentError('NETWORK_ERROR', '模型服务连接中断，请稍后重试。', 'NOT_APPLIED', true);
      }
      if (text.length === 0 || text.length > 6_000_000) {
        throw new AgentError('INVALID_PROVIDER_RESPONSE', '模型服务返回的数据无效。', 'NOT_APPLIED', true);
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new AgentError('INVALID_PROVIDER_RESPONSE', '模型服务返回的数据无法解析。', 'NOT_APPLIED', true);
      }
    } finally {
      globalThis.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', abortFromCaller);
    }
  }

  private httpError(status: number): AgentError {
    if (status === 401) return new AgentError('AUTH_INVALID', '模型服务认证失败，请检查当前会话中的 API Key。');
    if (status === 402) return new AgentError('CREDIT_REQUIRED', '模型服务账户余额不足或需要启用计费。');
    if (status === 403) return new AgentError('ACCESS_DENIED', '当前账户没有使用该模型或服务的权限。');
    if (status === 404) return new AgentError('MODEL_NOT_FOUND', '找不到所选模型或模型接口。');
    if (status === 408) return new AgentError('TIMEOUT', '模型服务响应超时，请稍后重试。', 'NOT_APPLIED', true);
    if (status === 429) return new AgentError('RATE_LIMIT', '模型服务请求过于频繁，请稍后重试。', 'NOT_APPLIED', true);
    if (status >= 500 && status <= 599) {
      return new AgentError('PROVIDER_UNAVAILABLE', '模型服务暂时不可用，请稍后重试。', 'NOT_APPLIED', true);
    }
    // Intentionally do not include the provider's response body, request data,
    // page context, or credentials in an error shown to the user.
    return new AgentError('PROVIDER_REJECTED', '模型服务拒绝了该请求，请检查模型配置后重试。');
  }
}
