import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleStop,
  ClipboardCheck,
  Eye,
  FileSearch,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  PanelTop,
  Play,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Sparkles,
  Wifi,
  XCircle,
} from 'lucide-react';
import { AgentRuntime } from '../agent/runtime';
import { BrowserAdapter } from '../browser/adapter';
import { OpenRouterClient } from '../model/openrouter';
import {
  DEFAULT_CONFIG,
  emptyUsage,
  type ModelConfig,
  type ModelInfo,
  type PageSnapshot,
  type Step,
  type StepProgress,
  type TaskStatus,
  type TaskView,
} from '../shared/types';

const SESSION_CONFIG_KEY = 'model-config';
const LOCAL_CONFIG_KEY = 'model-settings';

const STATUS_LABEL: Record<TaskStatus, string> = {
  IDLE: '准备就绪',
  PLANNING: '正在规划',
  WAITING_INPUT: '需要补充信息',
  READY: '计划已就绪',
  RUNNING: '正在执行',
  WAITING_CONFIRMATION: '等待填写确认',
  INTERRUPTED: '已中断',
  FAILED: '未完成',
  CANCELLED: '已取消',
  COMPLETED: '已完成',
};

const ERROR_LABEL: Record<string, string> = {
  UNAUTHORIZED: '鉴权未通过。请检查会话中的 API Key 后重试。',
  AUTH: '鉴权未通过。请检查会话中的 API Key 后重试。',
  PAYMENT_REQUIRED: '账户额度或付款状态不允许本次调用。',
  FORBIDDEN: '当前模型或来源不允许访问。请更换模型或授权当前网站。',
  NOT_FOUND: '未找到请求的模型或页面目标。请重新选择模型或观察页面。',
  TIMEOUT: '请求超时。请检查网络或稍后重试。',
  RATE_LIMITED: '请求过于频繁。请稍后再试。',
  SERVER: '服务暂时不可用。请稍后再试。',
  NETWORK: '网络连接未完成。请检查网络后重试。',
  CONSENT_REQUIRED: '请先确认允许将经安全过滤的页面内容发送给模型。',
  POLICY: '此操作不符合安全规则，未执行。',
  STALE_PAGE: '页面已变化。请重新读取当前页面后再试。',
  AMBIGUOUS_TARGET: '页面存在同名目标。请在任务中补充更具体的描述。',
  CANCELLED: '已取消当前任务。',
};

type RuntimeWithConfirmation = AgentRuntime & { confirmStep: () => void };
type Notice = { tone: 'success' | 'warning' | 'error'; message: string } | null;

function createIdleView(): TaskView {
  return {
    taskId: '',
    status: 'IDLE',
    input: '',
    progress: [],
    usage: emptyUsage(),
  };
}

function isFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function restoreConfig(sessionValue: unknown, localValue: unknown): ModelConfig {
  const session = sessionValue && typeof sessionValue === 'object' ? sessionValue as Record<string, unknown> : {};
  const local = localValue && typeof localValue === 'object' ? localValue as Record<string, unknown> : {};
  const mode = local.mode;

  return {
    apiKey: typeof session.apiKey === 'string' ? session.apiKey : '',
    model: typeof local.model === 'string' ? local.model : '',
    timeoutMs: Math.max(5_000, Math.min(120_000, isFiniteNumber(local.timeoutMs, DEFAULT_CONFIG.timeoutMs))),
    maxOutputTokens: Math.max(128, Math.min(8_000, isFiniteNumber(local.maxOutputTokens, DEFAULT_CONFIG.maxOutputTokens))),
    budgetUSD: Math.min(100, isFiniteNumber(local.budgetUSD, DEFAULT_CONFIG.budgetUSD)),
    maxCalls: Math.max(1, Math.min(20, Math.round(isFiniteNumber(local.maxCalls, DEFAULT_CONFIG.maxCalls)))),
    mode: mode === 'strict' || mode === 'validated' || mode === 'auto' ? mode : DEFAULT_CONFIG.mode,
    consent: local.consent === true,
  };
}

function messageForError(error: unknown): string {
  if(error instanceof Error && error.name==='AgentError')return error.message;
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code: unknown }).code);
    if (ERROR_LABEL[code]) return ERROR_LABEL[code];
    if (/401|unauthor/i.test(code)) return ERROR_LABEL.UNAUTHORIZED;
    if (/402|payment/i.test(code)) return ERROR_LABEL.PAYMENT_REQUIRED;
    if (/403|forbidden/i.test(code)) return ERROR_LABEL.FORBIDDEN;
    if (/404|not.?found/i.test(code)) return ERROR_LABEL.NOT_FOUND;
    if (/408|timeout/i.test(code)) return ERROR_LABEL.TIMEOUT;
    if (/429|rate/i.test(code)) return ERROR_LABEL.RATE_LIMITED;
    if (/5\d\d|server/i.test(code)) return ERROR_LABEL.SERVER;
  }
  return '操作未完成。请检查授权、连接和当前页面状态后重试。';
}

function looksSensitive(value: string | null | undefined): boolean {
  if (!value) return false;
  return /(?:\b(?:sk|rk|pk)_[a-z0-9_-]{12,}\b|\b(?:api[_ -]?key|secret|token|password|passwd|cvv|cvc)\b|密码|口令|验证码|身份证|护照号|社保号|银行卡|信用卡|安全码)/i.test(value)
    || /\b(?:\d[ -]?){13,19}\d\b/.test(value);
}

function safeText(value: string | null | undefined, fallback = '—'): string {
  if (!value) return fallback;
  if (looksSensitive(value)) return '已隐藏敏感内容';
  return value.length > 260 ? `${value.slice(0, 257)}…` : value;
}

function safeUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '尚未读取页面';
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 260);
  } catch {
    return '当前页面地址不可显示';
  }
}

function formatUsage(view: TaskView): string {
  const cost = view.usage.costUSD + view.usage.reservedUSD;
  if (!cost) return `${view.usage.calls} 次模型调用`;
  return `${view.usage.calls} 次调用 · 约 $${cost.toFixed(4)}`;
}

function stepStatus(step: Step, progress: StepProgress[]): StepProgress['status'] {
  return progress.find((item) => item.step.id === step.id)?.status ?? 'pending';
}

function stepStatusLabel(status: StepProgress['status']): string {
  return {
    pending: '待执行',
    running: '执行中',
    verified: '已验证',
    failed: '失败',
    unknown: '待重新观察',
  }[status];
}

function canConfirm(view: TaskView): Step | null {
  if (view.status !== 'WAITING_CONFIRMATION') return null;
  const active = view.progress.find((item) => item.status === 'running')?.step;
  return active?.type === 'FILL_TEXT' ? active : null;
}

export function App() {
  const adapterRef = useRef<BrowserAdapter | null>(null);
  if (!adapterRef.current) adapterRef.current = new BrowserAdapter();

  const runtimeRef = useRef<RuntimeWithConfirmation | null>(null);
  const [config, setConfig] = useState<ModelConfig>({ ...DEFAULT_CONFIG });
  const [view, setView] = useState<TaskView>(createIdleView);
  const [taskInput, setTaskInput] = useState('');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [snapshot, setSnapshot] = useState<PageSnapshot | undefined>();
  const [modelsLoading, setModelsLoading] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [storageIssue, setStorageIssue] = useState(false);

  const rebuildRuntime = useCallback((nextConfig: ModelConfig) => {
    const adapter = adapterRef.current;
    if (!adapter) return;
    const runtime = new AgentRuntime(adapter, nextConfig, (nextView) => {
      setView(nextView);
      if (nextView.snapshot) setSnapshot(nextView.snapshot);
    }) as RuntimeWithConfirmation;
    runtimeRef.current = runtime;
    setView(runtime.view);
  }, []);

  useEffect(() => {
    let alive = true;
    const restore = async () => {
      try {
        const [sessionStore, localStore] = await Promise.all([
          chrome.storage.session.get(SESSION_CONFIG_KEY),
          chrome.storage.local.get(LOCAL_CONFIG_KEY),
        ]);
        if (!alive) return;
        setConfig(restoreConfig(sessionStore[SESSION_CONFIG_KEY], localStore[LOCAL_CONFIG_KEY]));
        const saved=await chrome.storage.session.get('agent-checkpoint');
        const previous=saved['agent-checkpoint'];
        if(alive && previous && ['PLANNING','READY','RUNNING','WAITING_CONFIRMATION'].includes(previous.status))setNotice({tone:'warning',message:'上一次任务可能已中断。请重新读取页面并规划；未知结果动作不会自动重试。'});
      } catch {
        if (alive) setStorageIssue(true);
      } finally {
        if (alive) setHydrated(true);
      }
    };
    void restore();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    rebuildRuntime(config);
  }, [config, hydrated, rebuildRuntime]);

  useEffect(() => {
    if (!hydrated) return;
    const persist = async () => {
      try {
        await chrome.storage.session.set({ [SESSION_CONFIG_KEY]: { apiKey: config.apiKey } });
        await chrome.storage.local.set({
          [LOCAL_CONFIG_KEY]: {
            model: config.model,
            timeoutMs: config.timeoutMs,
            maxOutputTokens: config.maxOutputTokens,
            budgetUSD: config.budgetUSD,
            maxCalls: config.maxCalls,
            mode: config.mode,
            consent: config.consent,
          },
        });
      } catch {
        setStorageIssue(true);
      }
    };
    void persist();
  }, [config, hydrated]);

  const isActive = view.status === 'PLANNING' || view.status === 'RUNNING' || view.status === 'WAITING_CONFIRMATION';
  const isReady = hydrated && !isActive;
  const taskInputLocked = isActive || view.status === 'READY';
  const visibleSnapshot = view.snapshot ?? snapshot;
  const confirmationStep = canConfirm(view);

  const planSteps = view.plan?.steps ?? [];
  const stepsToShow = view.progress.length > 0 ? view.progress.map((item) => item.step) : planSteps;
  const viewError = view.error ? (ERROR_LABEL[view.error.code] ?? view.error.message) : null;
  const pageReady = Boolean(visibleSnapshot);

  const eligibleModels = useMemo(() => {
    const supports=(m:ModelInfo)=>m.supported_parameters.includes('structured_outputs');
    const price=(m:ModelInfo)=>Number(m.pricing.prompt)+Number(m.pricing.completion);
    return [...models].sort((a,b)=>Number(supports(b))-Number(supports(a))||price(a)-price(b)||a.name.localeCompare(b.name));
  }, [models]);

  const patchConfig = (patch: Partial<ModelConfig>) => {
    if (!isReady) return;
    setNotice(null);
    setConfig((previous) => ({ ...previous, ...patch }));
  };

  const requestAccess = async () => {
    if (isActive) return;
    setNotice(null);
    try {
      const nextSnapshot = await adapterRef.current?.requestAccess();
      if (!nextSnapshot) throw new Error('ACCESS_UNAVAILABLE');
      setSnapshot(nextSnapshot);
      setNotice({ tone: 'success', message: '已授权并读取当前页面。规划前仍会绑定该页面。' });
    } catch (error) {
      setNotice({ tone: 'error', message: messageForError(error) });
    }
  };

  const loadModels = async () => {
    if (modelsLoading) return;
    if (!config.consent) {
      setNotice({ tone: 'warning', message: '请先勾选页面外发同意，再获取实时模型列表。' });
      return;
    }
    setModelsLoading(true);
    setNotice(null);
    try {
      const found = await new OpenRouterClient(config).listModels();
      setModels(found);
      setNotice({ tone: 'success', message: `已获取 ${found.length} 个实时模型。请选择一个模型后再测试连接。` });
    } catch (error) {
      setNotice({ tone: 'error', message: messageForError(error) });
    } finally {
      setModelsLoading(false);
    }
  };

  const testConnection = async () => {
    if (!config.consent) {
      setNotice({ tone: 'warning', message: '请先确认页面外发同意。' });
      return;
    }
    if (!config.apiKey || !config.model) {
      setNotice({ tone: 'warning', message: '请先填写 API Key 并从实时列表选择模型。' });
      return;
    }
    setModelsLoading(true);
    setNotice(null);
    try {
      const connected=await new OpenRouterClient(config).testConnection();
      setNotice({ tone: 'success', message: connected });
    } catch (error) {
      setNotice({ tone: 'error', message: messageForError(error) });
    } finally {
      setModelsLoading(false);
    }
  };

  const makePlan = async () => {
    const input = taskInput.trim();
    if (!input) {
      setNotice({ tone: 'warning', message: '请描述你希望在当前页面完成的任务。' });
      return;
    }
    if (looksSensitive(input)) {
      setNotice({ tone: 'warning', message: '任务描述包含可能的敏感值。请移除密码、验证码、密钥或卡号后再继续。' });
      return;
    }
    if (!config.consent) {
      setNotice({ tone: 'warning', message: '请先确认可将经安全过滤的页面内容发送给模型。' });
      return;
    }
    if (!config.apiKey || !config.model) {
      setNotice({ tone: 'warning', message: '请先配置 API Key，并从实时模型列表选择模型。' });
      return;
    }
    const runtime = runtimeRef.current;
    if (!runtime) return;

    setNotice(null);
    try {
      // bindCurrent prevents a plan from silently using a tab selected at an earlier time.
      const bound = await adapterRef.current?.bindCurrent();
      if (!bound) throw new Error('ACCESS_UNAVAILABLE');
      setSnapshot(bound);
      await runtime.plan(input);
    } catch (error) {
      setNotice({ tone: 'error', message: messageForError(error) });
    }
  };

  const runPlan = async () => {
    if (view.status !== 'READY') return;
    setNotice(null);
    try {
      await runtimeRef.current?.run();
    } catch (error) {
      setNotice({ tone: 'error', message: messageForError(error) });
    }
  };

  const cancel = () => {
    runtimeRef.current?.cancel();
    setNotice({ tone: 'warning', message: '已请求取消。当前页面不会继续自动操作。' });
  };

  const retry = async () => {
    if (isActive) return;
    setNotice(null);
    try {
      await runtimeRef.current?.retry();
    } catch (error) {
      setNotice({ tone: 'error', message: messageForError(error) });
    }
  };

  const confirmFill = () => {
    if (!confirmationStep || !runtimeRef.current) return;
    setNotice(null);
    runtimeRef.current.confirmStep();
  };

  return (
    <main className="sidepanel-shell" aria-label="网页任务助手">
      <header className="app-header">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true"><Sparkles size={18} /></span>
          <div>
            <h1>网页任务助手</h1>
            <p>先规划，逐步验证</p>
          </div>
        </div>
        <span className={`status-pill status-${view.status.toLowerCase()}`}>{STATUS_LABEL[view.status]}</span>
      </header>

      <section className="page-card" aria-labelledby="page-title">
        <div className="section-heading">
          <div><PanelTop size={16} aria-hidden="true" /> <h2 id="page-title">当前页面</h2></div>
          {pageReady && <span className="verified-tag"><CheckCircle2 size={13} />已读取</span>}
        </div>
        <p className="page-name" title={safeText(visibleSnapshot?.title)}>{safeText(visibleSnapshot?.title, '尚未授权页面')}</p>
        <p className="page-url">{safeUrl(visibleSnapshot?.url)}</p>
        <button className="secondary-button full-width" type="button" onClick={requestAccess} disabled={isActive || !hydrated}>
          <Eye size={16} /> 授权当前网站并读取
        </button>
        <p className="helper-text">需由你点击授权；仅对当前网站生效，敏感字段不会读取或发送。</p>
      </section>

      <section className="task-card" aria-labelledby="task-title">
        <div className="section-heading">
          <div><Bot size={16} aria-hidden="true" /> <h2 id="task-title">任务</h2></div>
          <span className="usage-label">{formatUsage(view)}</span>
        </div>
        <label className="sr-only" htmlFor="task-input">描述要完成的网页任务</label>
        <textarea
          id="task-input"
          value={taskInput}
          onChange={(event) => setTaskInput(event.target.value.slice(0, 2000))}
          placeholder="例如：找到 Array.prototype.map()，打开详情并告诉我返回值。"
          disabled={!hydrated || taskInputLocked}
          maxLength={2000}
          rows={4}
        />
        <div className="task-footer">
          <span>{taskInput.length}/2000</span>
          {isActive && !view.plan && <button className="danger-button" type="button" onClick={cancel}><CircleStop size={16}/>取消</button>}
          <button className="primary-button" type="button" onClick={makePlan} disabled={!isReady || !taskInput.trim()}>
            {view.status === 'PLANNING' ? <LoaderCircle className="spin" size={16} /> : <FileSearch size={16} />}
            生成安全计划
          </button>
        </div>
        <p className="helper-text">不会自动提交表单、下载文件、打开新标签页或执行页面脚本。</p>
      </section>

      {(view.plan || stepsToShow.length > 0 || view.result) && (
        <section className="plan-card" aria-labelledby="plan-title">
          <div className="section-heading">
            <div><ClipboardCheck size={16} aria-hidden="true" /> <h2 id="plan-title">执行计划</h2></div>
            {view.plan?.status === 'ready' && <span className="verified-tag">已验证目标</span>}
          </div>
          {view.plan && <p className="plan-summary">{safeText(view.plan.summary)}</p>}
          {view.plan?.status === 'clarify' && view.plan.question && (
            <div className="clarify-box"><AlertTriangle size={16} /><span>{safeText(view.plan.question)}</span></div>
          )}
          {view.plan?.status === 'refused' && (
            <div className="clarify-box danger"><ShieldCheck size={16} /><span>此任务无法安全执行。请修改目标后重新规划。</span></div>
          )}
          {stepsToShow.length > 0 && (
            <ol className="step-list">
              {stepsToShow.map((step, index) => {
                const status = stepStatus(step, view.progress);
                const isFill = step.type === 'FILL_TEXT';
                return (
                  <li className={`step-row step-${status}`} key={step.id}>
                    <span className="step-number">{status === 'verified' ? <CheckCircle2 size={15} /> : index + 1}</span>
                    <div className="step-content">
                      <strong>{safeText(step.label)}</strong>
                      {step.target && <span className="step-target">目标：{safeText(step.target.name)}{step.target.context?` · ${safeText(step.target.context)}`:''}</span>}
                      {isFill && <span className="fill-preview">填写预览：{safeText(step.value)}</span>}
                      {view.progress.find((item) => item.step.id === step.id)?.detail && (
                        <span className="step-detail">{safeText(view.progress.find((item) => item.step.id === step.id)?.detail)}</span>
                      )}
                    </div>
                    <span className="step-status">{stepStatusLabel(status)}</span>
                  </li>
                );
              })}
            </ol>
          )}
          {view.result && (
            <div className={`result-box ${view.result.achieved ? 'success' : 'warning'}`}>
              {view.result.achieved ? <CheckCircle2 size={17} /> : <AlertTriangle size={17} />}
              <div><strong>{view.result.achieved ? '任务已完成' : '任务未完全完成'}</strong><p>{safeText(view.result.summary)}</p></div>
            </div>
          )}
          {view.result?.evidence.length ? (
            <ul className="evidence-list" aria-label="页面验证依据">
              {view.result.evidence.map((evidence, index) => <li key={index}>{safeText(evidence)}</li>)}
            </ul>
          ) : null}
          <div className="plan-actions">
            <button className="primary-button" type="button" onClick={runPlan} disabled={view.status !== 'READY'}>
              <Play size={16} /> 开始执行
            </button>
            {view.status==='READY' && <button className="secondary-button" type="button" onClick={cancel}>放弃计划</button>}
            {isActive ? (
              <button className="danger-button" type="button" onClick={cancel}><CircleStop size={16} /> 取消</button>
            ) : (view.status === 'FAILED' || view.status === 'INTERRUPTED' || view.status === 'CANCELLED') ? (
              <button className="secondary-button" type="button" onClick={retry}><RefreshCw size={16} /> 重试</button>
            ) : null}
          </div>
          {(view.status === 'INTERRUPTED' || view.status === 'FAILED') && (
            <p className="checkpoint-note"><RefreshCw size={14} /> 恢复检查点前需重新观察页面；不会自动继续执行。</p>
          )}
        </section>
      )}

      {confirmationStep && (
        <section className="confirmation-card" aria-live="assertive" aria-labelledby="confirmation-title">
          <div className="section-heading"><div><LockKeyhole size={17} aria-hidden="true" /><h2 id="confirmation-title">确认填写</h2></div></div>
          <p>即将向“{safeText(confirmationStep.target?.name)}”填写以下内容：</p>
          <div className="value-preview">{safeText(confirmationStep.value)}</div>
          <p className="helper-text">Agent仅填写并回读，不执行提交；网站自带自动保存可能由输入事件触发。</p>
          <div className="confirmation-actions">
            <button className="primary-button" type="button" onClick={confirmFill}><CheckCircle2 size={16} /> 确认填写</button>
            <button className="secondary-button" type="button" onClick={cancel}>取消任务</button>
          </div>
        </section>
      )}

      <section className="settings-card" aria-labelledby="settings-title">
        <button className="settings-toggle" type="button" onClick={() => setSettingsOpen((open) => !open)} aria-expanded={settingsOpen}>
          <span><Settings2 size={16} aria-hidden="true" /><strong id="settings-title">模型与隐私设置</strong></span>
          {settingsOpen ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
        </button>
        {settingsOpen && (
          <div className="settings-content">
            <label className="field-label" htmlFor="api-key"><KeyRound size={14} /> OpenRouter API Key</label>
            <input id="api-key" type="password" autoComplete="off" spellCheck="false" value={config.apiKey} disabled={!isReady} onChange={(event) => patchConfig({ apiKey: event.target.value })} placeholder="仅保存于当前会话" />
            <p className="helper-text">密钥仅保存到 chrome.storage.session，不会写入本地持久存储或显示在页面中。</p>

            <label className="field-label" htmlFor="model"><Bot size={14} /> 实时模型</label>
            <div className="inline-control">
              <select id="model" value={config.model} disabled={!isReady || modelsLoading} onChange={(event) => patchConfig({ model: event.target.value })}>
                <option value="">选择实时模型…</option>
                {config.model && !eligibleModels.some((model) => model.id === config.model) && <option value={config.model}>当前已保存模型</option>}
                {eligibleModels.map((model) => <option key={model.id} value={model.id}>{model.name || model.id} · {model.supported_parameters.includes('structured_outputs')?'Schema':'验证模式'} · ${(Number(model.pricing.prompt)*1e6).toFixed(2)}/${(Number(model.pricing.completion)*1e6).toFixed(2)}</option>)}
              </select>
              <button className="icon-button" type="button" onClick={loadModels} disabled={!isReady || modelsLoading} aria-label="获取实时模型列表" title="获取实时模型列表">
                {modelsLoading ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}
              </button>
            </div>
            <p className="helper-text">价格为输入/输出每百万Token美元参考价；目录不保证账户可调用，以实际连接测试为准。</p>

            <div className="settings-grid">
              <label><span>结构化模式</span><select value={config.mode} disabled={!isReady} onChange={(event) => patchConfig({ mode: event.target.value as ModelConfig['mode'] })}><option value="auto">自动</option><option value="strict">严格 Schema</option><option value="validated">验证后解析</option></select></label>
              <label><span>最大输出 Token</span><input type="number" min={128} max={8000} step={128} value={config.maxOutputTokens} disabled={!isReady} onChange={(event) => patchConfig({ maxOutputTokens: Number(event.target.value) || DEFAULT_CONFIG.maxOutputTokens })} /></label>
              <label><span>任务预算上限（USD）</span><input type="number" min={0} max={100} step={0.01} value={config.budgetUSD} disabled={!isReady} onChange={(event) => patchConfig({ budgetUSD: Number(event.target.value) || 0 })} /></label>
              <label><span>最大调用次数</span><input type="number" min={1} max={20} step={1} value={config.maxCalls} disabled={!isReady} onChange={(event) => patchConfig({ maxCalls: Number(event.target.value) || 1 })} /></label>
            </div>
            <label className="consent-row"><input type="checkbox" checked={config.consent} disabled={!isReady} onChange={(event) => patchConfig({ consent: event.target.checked })} /><span>我同意将<strong>经安全过滤</strong>的必要页面内容发送给 OpenRouter，且可能由外部模型提供商处理，用于任务规划与验证。</span></label>
            <p className="helper-text">连接测试会进行一次最小模型调用，计入所配置预算。</p>
            <button className="secondary-button full-width" type="button" onClick={testConnection} disabled={!isReady || modelsLoading}><Wifi size={16} /> 测试鉴权与连接</button>
          </div>
        )}
      </section>

      {(notice || viewError || storageIssue) && (
        <div className={`notice ${notice?.tone ?? (viewError || storageIssue ? 'error' : 'warning')}`} role="status">
          {notice?.tone === 'success' ? <CheckCircle2 size={17} /> : notice?.tone === 'warning' ? <AlertTriangle size={17} /> : <XCircle size={17} />}
          <span>{notice?.message ?? viewError ?? '浏览器会话存储不可用。API Key 未被持久保存；请检查扩展权限。'}</span>
        </div>
      )}
    </main>
  );
}
