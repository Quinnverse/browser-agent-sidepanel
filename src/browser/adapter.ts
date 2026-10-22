import { AgentError, type ActionResult, type PageSnapshot, type Step } from '../shared/types';
import { validateStep } from './policy';
import {browserTrace,ENTRY_BINDING_KEY,type EntryBinding} from '../shared/browser-diagnostics';

type ContentRequest = {
  channel: 'agent-browser-v1';
  requestId: string;
  op: 'READ' | 'EXECUTE';
  step?: Step;
  expected?: { documentId: string; version: number; snapshotId: string; origin: string; url: string };
  /** Runtime only calls execute after its WAITING_CONFIRMATION transition. */
  userConfirmedFill?: true;
  fillPreview?: string;
};

type ContentFailure = { code: string; message: string; effect?: ActionResult['effect']; retryable?: boolean };
type ContentResponse = {
  channel: 'agent-browser-v1';
  requestId: string;
  ok: boolean;
  snapshot?: PageSnapshot;
  result?: ActionResult;
  navigation?: { expectedHref: string; oldUrl: string; hashTarget?: string };
  error?: ContentFailure;
};

type Binding = { tabId: number; url: string; origin: string };
const CHANNEL = 'agent-browser-v1' as const;
const NAVIGATION_TIMEOUT_MS = 8_000;

function error(code: string, message: string, effect: ActionResult['effect'] = 'NOT_APPLIED', retryable = false): AgentError {
  return new AgentError(code, message, effect, retryable);
}

function sanitizedUrl(input: string): string {
  try {
    const url = new URL(input);
    for (const key of [...url.searchParams.keys()]) {
      if (/token|key|secret|password|auth|code|session|signature|email|phone|mobile|address/i.test(key)) url.searchParams.set(key, 'REDACTED');
    }
    if (/(token|key|secret|password|auth|code|session|signature|email|phone|mobile|address)=/i.test(url.hash)) url.hash = 'REDACTED';
    return url.toString();
  } catch {
    return input;
  }
}

function originOf(input: string): string | null {
  try {
    const url = new URL(input);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

function requestId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `r-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw error('CANCELLED', '操作已取消。', 'NOT_APPLIED');
}

/** A narrow MV3 tab adapter; all page work is performed by the top-frame content script. */
export class BrowserAdapter {
  private binding: Binding | null = null;

  getBinding(): { tabId: number; url: string } | null {
    return this.binding ? { tabId: this.binding.tabId, url: this.binding.url } : null;
  }

  async bindCurrent(): Promise<PageSnapshot> {
    this.binding = null;
    const tab = await this.activeTab();
    return this.bindTab(tab);
  }

  /** Must be called by UI from a direct user gesture; it never asks for broad host access. */
  async requestAccess(): Promise<PageSnapshot> {
    this.binding = null;
    const tab = await this.activeTab();
    const rawUrl = tab.url;
    const origin = rawUrl ? originOf(rawUrl) : null;
    if (!origin) throw error('UNSUPPORTED_PAGE', '只能授权并读取普通 HTTP(S) 网站。');
    browserTrace('ACCESS_REQUEST',{tabId:tab.id,windowId:tab.windowId,origin});
    try{return await this.bindTab(tab);}catch(caught){
      if(!(caught instanceof AgentError)||caught.code!=='INJECTION_ACCESS_DENIED')throw caught;
    }

    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    } catch {
      browserTrace('ORIGIN_PERMISSION',{tabId:tab.id,ok:false,code:'ACCESS_REQUEST_FAILED',origin});
      throw error('ACCESS_REQUEST_FAILED', '无法请求当前网站授权，请检查扩展权限后重试。');
    }
    browserTrace('ORIGIN_PERMISSION',{tabId:tab.id,ok:granted,origin});
    if (!granted) throw error('ACCESS_DENIED', '未获得当前网站授权，未读取页面内容。');
    const current=await this.activeTab();
    if(current.id!==tab.id||!current.url||originOf(current.url)!==origin)throw error('ORIGIN_CHANGED','授权期间页面或标签已变化，请重新点击工具栏入口。');
    return this.bindTab(current);
  }

  async read(signal?: AbortSignal): Promise<PageSnapshot> {
    throwIfAborted(signal);
    const binding = await this.requireCurrentBinding();
    const response = await this.send(binding.tabId, { op: 'READ' }, signal);
    const snapshot = response.snapshot;
    if (!snapshot) throw error('INVALID_PAGE_RESPONSE', '页面未返回可用快照，请重新观察页面。', 'UNKNOWN', true);
    this.assertSnapshot(snapshot, binding);
    this.binding = { ...binding, url: snapshot.url };
    return snapshot;
  }

  async execute(step: Step, signal?: AbortSignal): Promise<ActionResult> {
    throwIfAborted(signal);
    const binding = await this.requireCurrentBinding();
    const before = await this.read(signal);
    validateStep(step, before);

    const fillPreview = step.type === 'FILL_TEXT' && step.value !== null
      ? `将填写 ${step.value.length} 个字符（内容已隐藏）`
      : undefined;
    const response = await this.send(binding.tabId, {
      op: 'EXECUTE',
      step,
      expected: {
        documentId: before.documentId,
        version: before.version,
        snapshotId: before.snapshotId,
        origin: before.origin,
        url: before.url,
      },
      ...(step.type === 'FILL_TEXT' ? { userConfirmedFill: true as const, fillPreview } : {}),
    }, signal);

    if (!response.result) throw error('INVALID_PAGE_RESPONSE', '页面未返回动作状态，请重新观察页面。', 'UNKNOWN', true);
    if (!response.result.ok) throw error('PAGE_ACTION_FAILED', '页面动作未完成，请重新观察页面后重试。', response.result.effect);

    if (step.type === 'CLICK_LINK') {
      const navigation = response.navigation;
      if (!navigation) throw error('INVALID_PAGE_RESPONSE', '链接动作缺少可验证目标，未继续执行。', 'UNKNOWN', true);
      await this.waitForExpectedNavigation(binding.tabId, navigation, before.origin, signal);
    }

    // Re-observe after every stateful action; no action is ever replayed on a stale response.
    const after = await this.readAfterAction(signal,step.type==='CLICK_LINK'?response.navigation?.expectedHref:undefined);
    if (step.type === 'FIND_ELEMENT') validateStep(step, after);
    if (step.type === 'CLICK_LINK' && after.origin !== before.origin) {
      throw error('ORIGIN_CHANGED', '页面已离开已授权来源，系统不会跨来源继续。', 'UNKNOWN');
    }
    return {
      ...response.result,
      before: response.result.before ? this.safeDetail(response.result.before) : undefined,
      after: response.result.after,
      url: after.url,
      targetName: step.target?.name,
    };
  }

  private navigationMatches(current:string,expected:string):boolean{try{const a=new URL(current),b=new URL(expected);return a.origin===b.origin&&a.pathname===b.pathname&&a.search===b.search&&(!b.hash||a.hash===b.hash);}catch{return false;}}

  private async readAfterAction(signal?: AbortSignal,expectedHref?:string): Promise<PageSnapshot> {
    const deadline = Date.now() + 2_500;
    let last: unknown;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      try {
        const snapshot=await this.read(signal);
        if(!expectedHref||this.navigationMatches(snapshot.url,expectedHref))return snapshot;
      } catch (caught) {
        last = caught;
        await this.delay(120, signal);
      }
    }
    if (last instanceof AgentError) throw last;
    throw error('PAGE_NOT_READY', '页面状态尚未稳定，请重新观察页面。', 'UNKNOWN', true);
  }

  private async bindTab(tab: chrome.tabs.Tab): Promise<PageSnapshot> {
    if (typeof tab.id !== 'number' || !tab.url) throw error('NO_ACTIVE_TAB', '未找到可授权的当前网页。');
    const origin = originOf(tab.url);
    if (!origin) throw error('UNSUPPORTED_PAGE', '只能读取普通 HTTP(S) 网站。');
    const temporary: Binding = { tabId: tab.id, url: sanitizedUrl(tab.url), origin };
    const response = await this.send(tab.id, { op: 'READ' });
    if (!response.snapshot) throw error('CONTENT_UNAVAILABLE', '当前网页尚未准备好，请刷新后重新授权。', 'UNKNOWN', true);
    this.assertSnapshot(response.snapshot, temporary);
    this.binding = { ...temporary, url: response.snapshot.url };
    browserTrace('SNAPSHOT_BOUND',{tabId:tab.id,windowId:tab.windowId,origin,ok:true});
    return response.snapshot;
  }

  private async activeTab(): Promise<chrome.tabs.Tab> {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    let tab = tabs[0];
    if (!tab) throw error('NO_ACTIVE_TAB', '未找到当前网页。');
    const stored=await chrome.storage.session.get(ENTRY_BINDING_KEY);
    const entry=stored[ENTRY_BINDING_KEY] as EntryBinding|undefined;
    if(entry&&(entry.tabId!==tab.id||entry.windowId!==tab.windowId)){
      browserTrace('TARGET_CHECK',{tabId:tab.id,windowId:tab.windowId,ok:false,code:'ENTRY_TAB_CHANGED'});
      throw error('ENTRY_TAB_CHANGED','当前标签与工具栏入口不同，请在目标网页重新点击扩展图标。','NOT_APPLIED',true);
    }
    // A receipt is a binding hint, not proof of Chrome permission. Re-read actual tab metadata.
    if(!tab.url&&entry&&Date.now()-entry.at<1500&&typeof tab.id==='number'){
      const deadline=Date.now()+600;
      while(!tab.url&&Date.now()<deadline){await this.delay(60);tab=await chrome.tabs.get(tab.id!);}
    }
    browserTrace('TARGET_CHECK',{tabId:tab.id,windowId:tab.windowId,urlAvailable:!!tab.url,ok:!!tab.url,code:tab.url?'TARGET_READY':'TAB_ACCESS_REQUIRED'});
    if(!tab.url)throw error('TAB_ACCESS_REQUIRED','当前标签未获得可读访问权限。请在普通网页真实点击工具栏扩展图标后重试；面板打开不等于页面已授权。','NOT_APPLIED',true);
    return tab;
  }

  private async requireCurrentBinding(): Promise<Binding> {
    if (!this.binding) throw error('NO_BINDING', '请先授权当前网站并读取页面。');
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(this.binding.tabId);
    } catch {
      this.binding = null;
      throw error('TAB_CLOSED', '已授权的标签页已关闭，请重新授权。');
    }
    const currentOrigin = tab.url ? originOf(tab.url) : null;
    if (!currentOrigin || currentOrigin !== this.binding.origin) {
      this.binding = null;
      throw error('ORIGIN_CHANGED', '页面来源已变化，系统不会跨来源继续，请重新授权。');
    }
    return { ...this.binding, url: sanitizedUrl(tab.url ?? this.binding.url) };
  }

  private assertSnapshot(snapshot: PageSnapshot, binding: Binding): void {
    if (!snapshot || typeof snapshot.tabId !== 'number' || snapshot.tabId !== binding.tabId ||
      !snapshot.documentId || !snapshot.snapshotId || snapshot.origin !== binding.origin ||
      originOf(snapshot.url) !== binding.origin) {
      throw error('INVALID_PAGE_RESPONSE', '页面响应与已授权标签页不匹配，未继续操作。', 'UNKNOWN', true);
    }
  }

  private async send(tabId: number, body: Omit<ContentRequest, 'channel' | 'requestId'>, signal?: AbortSignal): Promise<ContentResponse> {
    throwIfAborted(signal);
    const id = requestId();
    let response: unknown;
    if(body.op==='READ'){
      browserTrace('CONTENT_INJECTION',{tabId,requestId:id});
      try{await this.withAbort(chrome.scripting.executeScript({target:{tabId,allFrames:false},files:['content.js']}),signal);}
      catch(caught){
        if(caught instanceof AgentError)throw caught;
        const message=caught instanceof Error?caught.message:'';
        const code=/cannot access|host permission|permission to access|not allowed to access/i.test(message)?'INJECTION_ACCESS_DENIED':'CONTENT_INJECTION_FAILED';
        browserTrace('CONTENT_INJECTION',{tabId,requestId:id,ok:false,code});
        throw error(code,code==='INJECTION_ACCESS_DENIED'?'Chrome未允许读取该标签，请重新点击工具栏图标授权。':'内容脚本未能注入。页面可能正在导航，请重新读取。','NOT_APPLIED',true);
      }
      browserTrace('CONTENT_INJECTION',{tabId,requestId:id,ok:true});
    }
    try {
      // READ may reinject its idempotent listener; EXECUTE is never replayed.
      browserTrace('CONTENT_MESSAGE',{tabId,requestId:id});
      response = await this.withAbort(chrome.tabs.sendMessage(tabId, { channel: CHANNEL, requestId: id, ...body } satisfies ContentRequest), signal);
    } catch (caught) {
      if (caught instanceof AgentError) throw caught;
      browserTrace('CONTENT_MESSAGE',{tabId,requestId:id,ok:false,code:'CONTENT_MESSAGE_FAILED'});
      throw error('CONTENT_UNAVAILABLE', '无法读取页面，请重新点击工具栏扩展图标授权当前标签。', body.op==='EXECUTE'?'UNKNOWN':'NOT_APPLIED', true);
    }
    if (!response || typeof response !== 'object') throw error('INVALID_PAGE_RESPONSE', '页面响应无效，未继续操作。', 'UNKNOWN', true);
    const message = response as ContentResponse;
    if (message.channel !== CHANNEL || message.requestId !== id || typeof message.ok !== 'boolean') {
      throw error('INVALID_PAGE_RESPONSE', '页面响应关联校验失败，未继续操作。', 'UNKNOWN', true);
    }
    browserTrace('CONTENT_RESPONSE',{tabId,requestId:id,ok:message.ok,code:message.ok?'RESPONSE_CORRELATED':'PAGE_RESPONSE_REJECTED'});
    if (!message.ok) {
      const failure = message.error;
      throw error(
        typeof failure?.code === 'string' ? failure.code : 'PAGE_ACTION_FAILED',
        this.safeDetail(failure?.message ?? '页面拒绝了该动作。'),
        failure?.effect ?? 'NOT_APPLIED',
        Boolean(failure?.retryable),
      );
    }
    // A content script cannot discover its Chrome tab id. tabs.sendMessage targets exactly
    // one top frame, so attach the known destination only after channel/id validation.
    if (message.snapshot) {
      if (message.snapshot.tabId !== -1) {
        throw error('INVALID_PAGE_RESPONSE', '页面快照标签页标识无效，未继续操作。', 'UNKNOWN', true);
      }
      return { ...message, snapshot: { ...message.snapshot, tabId } };
    }
    return message;
  }

  private async waitForExpectedNavigation(
    tabId: number,
    navigation: NonNullable<ContentResponse['navigation']>,
    allowedOrigin: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const expected = originOf(navigation.expectedHref);
    if (!expected || expected !== allowedOrigin) throw error('UNSAFE_LINK', '链接目标不在已授权来源内。');
    const deadline = Date.now() + NAVIGATION_TIMEOUT_MS;
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      let tab: chrome.tabs.Tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        throw error('TAB_CLOSED', '链接打开前标签页已关闭。', 'UNKNOWN');
      }
      const current = tab.url ? sanitizedUrl(tab.url) : '';
      if (originOf(tab.url ?? '') !== allowedOrigin) throw error('ORIGIN_CHANGED', '链接尝试离开已授权来源，系统已停止。', 'UNKNOWN');
      // A committed expected document does not need every advertisement/iframe to finish.
      if(this.navigationMatches(current,navigation.expectedHref))return;
      await this.delay(100, signal);
    }
    throw error('NAVIGATION_UNVERIFIED', '链接目标未能在限定时间内得到验证，请重新观察页面。', 'UNKNOWN', true);
  }

  private safeDetail(value: string): string {
    return /api[ _-]?key|token|secret|password|bearer|\b\d{13,19}\b/i.test(value)
      ? '页面已返回受保护状态。'
      : value.slice(0, 300);
  }

  private delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return this.withAbort(new Promise<void>((resolve) => setTimeout(resolve, milliseconds)), signal);
  }

  private withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(error('CANCELLED', '操作已取消。'));
    return new Promise<T>((resolve, reject) => {
      const timer=setTimeout(()=>reject(error('ACTION_TIMEOUT','页面响应超时，请检查实际页面状态。','UNKNOWN',true)),10000);
      const onAbort = () => reject(error('CANCELLED', '操作已取消。'));
      signal?.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject).finally(() => {clearTimeout(timer);signal?.removeEventListener('abort', onAbort);});
    });
  }
}
