import { StepSchema, type ActionResult, type ElementInfo, type PageSnapshot, type Step, type Target } from '../shared/types';
import {isDangerousUrl} from '../browser/policy';

(() => {
  if (window.top !== window) return;
  const INSTALL_KEY = '__agentBrowserContentV1Installed__';
  const scope = globalThis as typeof globalThis & { [INSTALL_KEY]?: boolean };
  if (scope[INSTALL_KEY]) return;
  scope[INSTALL_KEY] = true;

  const CHANNEL = 'agent-browser-v1' as const;
  const MAX_TEXT = 12_000;
  const MAX_ELEMENTS = 360;
  const DANGEROUS = /\b(delete|remove|destroy|erase|wipe|purchase|buy|pay|checkout|order|transfer|withdraw|wire|donate|subscribe|submit|send|publish|post|share|confirm|approve|apply|sign)\b|删除|移除|销毁|清空|购买|付款|支付|结账|下单|转账|提现|捐款|订阅|提交|发送|发布|分享|确认|批准|申请|签署/i;
  const SENSITIVE_WORDS = /\b(password|passcode|credential|secret|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|authorization|bearer|oauth|otp|one[ _-]?time|verification[ _-]?code|cvv|cvc|card[ _-]?number|credit[ _-]?card|debit[ _-]?card|ssn|social[ _-]?security|bank[ _-]?account|routing[ _-]?number|iban|wallet|private[ _-]?key)\b|密码|口令|凭证|密钥|令牌|验证码|验证代码|信用卡|银行卡|卡号|安全码|身份证|社保号|银行账户|开户行|私钥/i;
  const PERSONAL_WORDS = /\b(email|e-mail|phone|mobile|tel|address|birth|birthday)\b|邮箱|邮件|手机|电话|住址|地址|生日/i;
  const SENSITIVE_QUERY = /(?:^|[?#&])(token|key|api[_-]?key|secret|password|auth|code|session|signature|email|phone|mobile|address)=/i;

  type Expected = { documentId: string; version: number; snapshotId: string; origin: string; url: string };
  type Request = {
    channel: typeof CHANNEL;
    requestId: string;
    op: 'READ' | 'EXECUTE';
    step?: Step;
    expected?: Expected;
    userConfirmedFill?: true;
    fillPreview?: string;
  };
  type Response = {
    channel: typeof CHANNEL;
    requestId: string;
    ok: boolean;
    snapshot?: PageSnapshot;
    result?: ActionResult;
    navigation?: { expectedHref: string; oldUrl: string; hashTarget?: string };
    error?: { code: string; message: string; effect?: ActionResult['effect']; retryable?: boolean };
  };

  let version = 0;
  const documentId = globalThis.crypto?.randomUUID?.() ?? `d-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const lower = (value: string) => normalize(value).toLocaleLowerCase();
  const sensitiveDescriptor = (value: string) => SENSITIVE_WORDS.test(value) || PERSONAL_WORDS.test(value);
  const sensitiveValue = (value: string) => SENSITIVE_WORDS.test(value) || /\b(?:sk|rk|pk)_[A-Za-z0-9_-]{16,}\b|\b(?:Bearer\s+)?[A-Za-z0-9._~+/-]{24,}\b|\b(?:\d[ -]?){10,19}\b|\b\d{3}-?\d{2}-?\d{4}\b|\b[A-Z]\d{17}[0-9X]\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(value);

  function safeUrl(raw: string): string {
    try {
      const url = new URL(raw, location.href);
      url.username='';url.password='';
      for (const key of [...url.searchParams.keys()]) {
        if (/token|key|secret|password|auth|code|session|signature|email|phone|mobile|address/i.test(key)) url.searchParams.set(key, 'REDACTED');
      }
      if (/(token|key|secret|password|auth|code|session|signature|email|phone|mobile|address)=/i.test(url.hash)) url.hash = 'REDACTED';
      return url.toString();
    } catch {
      return location.origin;
    }
  }

  function redact(value: string, max = 500): string {
    let result = value;
    result=result.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk|pk)_[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,'[已隐藏凭据]');
    result = result.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[已隐藏邮箱]');
    result = result.replace(/\b(?:\d[ -]?){10,19}\b/g, '[已隐藏号码]');
    result = result.replace(/\b\d{3}-?\d{2}-?\d{4}\b/g, '[已隐藏号码]');
    result = result.replace(/\b[A-Z]\d{17}[0-9X]\b/gi, '[已隐藏证件号]');
    result = result.replace(/\b((?:api[ _-]?key|token|secret|password|authorization|bearer)\s*[:=]\s*)[^\s,;]{4,}/gi, '$1[已隐藏]');
    return normalize(result).slice(0, max);
  }

  function visible(element: Element): boolean {
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    for(let ancestor=element.parentElement;ancestor;ancestor=ancestor.parentElement){if(Number(getComputedStyle(ancestor).opacity)===0||ancestor.hasAttribute('hidden'))return false;}
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function enabled(element: Element): boolean {
    if(element.getAttribute('aria-disabled')==='true'||element.closest('[inert]'))return false;
    return !(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLButtonElement || element instanceof HTMLSelectElement) || !element.disabled;
  }

  function ariaLabelledBy(element: Element): string {
    const ids = element.getAttribute('aria-labelledby')?.split(/\s+/).filter(Boolean) ?? [];
    return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
  }

  function labelText(element: Element): string {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return '';
    const direct = element.labels ? [...element.labels].map((label) => label.textContent ?? '').join(' ') : '';
    const idLabel = element.id ? document.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent ?? '' : '';
    return `${direct} ${idLabel}`;
  }

  const primaryRoot=():Element=>document.querySelector('main, [role="main"], #main')??document.body;

  function semanticName(element: Element): string {
    const elementText = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? ''
      : element.textContent ?? '';
    const label=element instanceof HTMLInputElement||element instanceof HTMLTextAreaElement ? [...(element.labels??[])].map(x=>x.textContent??'').join(' ') : '';
    return redact(element.getAttribute('aria-label') || ariaLabelledBy(element) || label || normalize(elementText) || element.getAttribute('title') || element.getAttribute('placeholder') || element.getAttribute('alt') || '',300);
  }

  function contextOf(element: Element): string {
    const parent = element.closest('main, article, section, nav, form, [role="main"], [role="navigation"]');
    return redact(parent?.getAttribute('aria-label') ?? parent?.querySelector('h1,h2,h3')?.textContent ?? '', 160);
  }

  function isAllowedTextbox(element: Element): boolean {
    const meta=['id','name','autocomplete','aria-label','placeholder'].map(x=>element.getAttribute(x)||'').join(' ');
    if (sensitiveDescriptor(`${semanticName(element)} ${contextOf(element)} ${meta}`)) return false;
    if(element instanceof HTMLInputElement||element instanceof HTMLTextAreaElement){if(element.readOnly||element.disabled)return false;}
    if (element instanceof HTMLInputElement) return ['text', 'search'].includes((element.type || 'text').toLowerCase());
    return element instanceof HTMLTextAreaElement;
  }

  function hrefFor(element: Element): string | undefined {
    if (!(element instanceof HTMLAnchorElement)) return undefined;
    const raw = element.getAttribute('href');
    if (!raw || /^\s*(javascript:|data:|vbscript:)/i.test(raw)) return undefined;
    const resolved = new URL(raw, location.href);
    if (!/^https?:$/.test(resolved.protocol) || SENSITIVE_QUERY.test(resolved.search)) return undefined;
    return safeUrl(resolved.href);
  }

  function elementInfo(element: Element, kind: ElementInfo['kind'], index: number): ElementInfo | null {
    const name = semanticName(element);
    if (!name || sensitiveValue(name)) return null;
    const context = contextOf(element);
    if (kind === 'textbox' && !isAllowedTextbox(element)) return null;
    const info: ElementInfo = {
      ref: `${kind}-${index}`,
      kind,
      name,
      visible: visible(element),
      disabled: !enabled(element),
      ...(context ? { context } : {}),
    };
    if (kind === 'textbox') info.fillable = isAllowedTextbox(element) && enabled(element) && visible(element);
    const href = hrefFor(element);
    if (href) info.href = href;
    return info;
  }

  function collectElements(): ElementInfo[] {
    const listed: ElementInfo[] = [];
    const selectors: Array<[ElementInfo['kind'], string]> = [
      ['link', 'a[href]'],
      ['textbox', 'input, textarea, [contenteditable="true"], [role="textbox"]'],
      ['heading', 'h1,h2,h3,h4,h5,h6,[role="heading"]'],
      ['text', 'p,li,dt,dd,td,th,figcaption,blockquote,[role="note"]'],
    ];
    for (const [kind, selector] of selectors) {
      let count=0;const perKind={link:160,textbox:30,heading:60,text:100}[kind];
      for (const element of primaryRoot().querySelectorAll(selector)) {
        if(count++>=perKind)break;
        if (listed.length >= MAX_ELEMENTS) return listed;
        const info = elementInfo(element, kind, listed.length + 1);
        if (info) listed.push(info);
      }
    }
    return listed;
  }

  function pageText(): string {
    const root=primaryRoot();if(!root)return '';
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);const chunks:string[]=[];let length=0;let node:Node|null;
    while((node=walker.nextNode())&&length<MAX_TEXT*2){const parent=node.parentElement;if(!parent||parent.closest('script,style,noscript,template,svg,canvas,iframe,object,embed,input,textarea,select,option,button,[contenteditable],[aria-hidden="true"],[hidden]'))continue;
      if(!visible(parent))continue;const text=normalize(node.textContent||'');if(!text)continue;chunks.push(text);length+=text.length+1;}
    return redact(chunks.join(' '),MAX_TEXT);
  }

  function snapshot(): PageSnapshot {
    const url = safeUrl(location.href);
    return {
      tabId: -1, // adapter replaces no fields; content has no tab identity, Chrome supplies no safe page-side tab id.
      url,
      title: redact(document.title, 300),
      origin: location.origin,
      documentId,
      version,
      snapshotId: `${documentId}:${version}`,
      text: pageText(),
      elements: collectElements(),
      truncated: pageText().length >= MAX_TEXT,
      capturedAt: Date.now(),
    };
  }

  function matches(target: Target, element: Element, kind: ElementInfo['kind']): boolean {
    if (target.kind !== kind) return false;
    const wanted = lower(target.name);
    const actual = lower(semanticName(element));
    if (!wanted || !actual || (target.exact ? wanted !== actual : !actual.includes(wanted))) return false;
    if (target.href !== null && hrefFor(element) !== target.href) return false;
    if(target.context && lower(contextOf(element))!==lower(target.context))return false;
    return true;
  }

  function candidates(target: Target): Element[] {
    const selector: Record<ElementInfo['kind'], string> = {
      link: 'a[href]',
      textbox: 'input, textarea, [contenteditable="true"], [role="textbox"]',
      heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]',
      text: 'p,li,dt,dd,td,th,figcaption,blockquote,[role="note"]',
    };
    return [...primaryRoot().querySelectorAll(selector[target.kind])].filter((element) => matches(target, element, target.kind));
  }

  function resolveTarget(target: Target, action: Step['type']): Element {
    if (sensitiveDescriptor(target.name) || DANGEROUS.test(target.name)) throw coded('UNSAFE_TARGET', '目标涉及敏感或危险操作，未执行。');
    const found = candidates(target);
    if (found.length === 0) throw coded('TARGET_NOT_FOUND', '当前页面未找到该语义化目标，请重新观察页面。', true);
    if (found.length > 1) throw coded('TARGET_AMBIGUOUS', '页面存在多个同名目标，需要用户澄清后才能继续。');
    const element = found[0];
    if (action !== 'FIND_ELEMENT' && (!visible(element) || !enabled(element))) {
      throw coded('TARGET_UNAVAILABLE', '目标当前不可见或不可用，请重新观察页面。', true);
    }
    if (sensitiveDescriptor(`${semanticName(element)} ${contextOf(element)}`)) throw coded('SENSITIVE_TARGET', '敏感字段不会被读取或操作。');
    return element;
  }

  function ensureExpected(expected: Expected): void {
    const current = snapshot();
    if (expected.documentId !== current.documentId || expected.version !== current.version || expected.snapshotId !== current.snapshotId ||
        expected.origin !== current.origin || expected.url !== current.url) {
      throw coded('STALE_PAGE', '页面状态已变化，请重新观察页面后再执行。', true);
    }
  }

  async function ensureUnobscured(element: Element): Promise<void> {
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    await new Promise<void>(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok())));
    const rect = element.getBoundingClientRect();
    const x = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
    const y = Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1);
    const top = document.elementFromPoint(x, y);
      if (!top || (top !== element && !element.contains(top))) {
        throw coded('TARGET_OBSCURED', '目标被其他页面内容遮挡，未执行操作。', true);
      }
  }

  function coded(code: string, message: string, retryable = false, effect: ActionResult['effect'] = 'NOT_APPLIED'): Error & { code: string; retryable: boolean; effect: ActionResult['effect'] } {
    return Object.assign(new Error(message), { code, retryable, effect });
  }

  function result(message: string, effect: ActionResult['effect'] = 'APPLIED', extras: Partial<ActionResult> = {}): ActionResult {
    return { ok: true, effect, message, ...extras };
  }

  function noSubmitBriefly(): void {
    const blocker = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('submit', blocker, true);
    window.setTimeout(() => document.removeEventListener('submit', blocker, true), 750);
  }

  function setText(element: Element, value: string): void {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (!setter) throw coded('FILL_FAILED', '普通文本框不可填写，未执行。');
      setter.call(element, value);
    } else if (element.getAttribute('contenteditable') === 'true' || element.getAttribute('role') === 'textbox') {
      element.textContent = value;
    } else {
      throw coded('FILL_FAILED', '目标不是允许填写的普通文本框。');
    }
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: null }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function ordinaryLink(element: Element): HTMLAnchorElement {
    if (!(element instanceof HTMLAnchorElement)) throw coded('UNSAFE_LINK', '只允许操作普通链接。');
    const raw = element.getAttribute('href');
    const target = element.getAttribute('target');
    const baseTarget = document.querySelector('base[target]')?.getAttribute('target');
    if (!raw || /^\s*(javascript:|data:|vbscript:)/i.test(raw) || element.hasAttribute('download') ||
      (target && target.toLowerCase() !== '_self') || (baseTarget && baseTarget.toLowerCase() !== '_self')) {
      throw coded('UNSAFE_LINK', '已拒绝脚本、下载或新标签页链接。');
    }
    const url = new URL(raw, location.href);
    if (!/^https?:$/.test(url.protocol) || url.origin !== location.origin || SENSITIVE_QUERY.test(url.search)) {
      throw coded('UNSAFE_LINK', '只允许普通同源链接。');
    }
    if(isDangerousUrl(url))throw coded('DANGEROUS_ACTION','链接地址可能触发外部影响操作，未执行。');
    if (DANGEROUS.test(`${semanticName(element)} ${contextOf(element)}`)) throw coded('DANGEROUS_ACTION', '链接可能触发提交、交易或破坏性操作，未执行。');
    return element;
  }

  async function execute(step: Step, request: Request): Promise<Pick<Response, 'result' | 'navigation'>> {
    if (!request.expected) throw coded('INVALID_REQUEST', '缺少页面状态关联，未执行。');
    ensureExpected(request.expected);
    if (!StepSchema.safeParse(step).success) throw coded('INVALID_STEP','动作未通过严格Schema校验。');

    if (step.type === 'READ_PAGE') {
      if (step.target !== null || step.value !== null) throw coded('INVALID_STEP', '读取步骤格式无效。');
      return { result: result('已重新观察页面。') };
    }
    if (!step.target) throw coded('INVALID_TARGET', '缺少语义化目标，未执行。');
    if (step.type !== 'FILL_TEXT' && step.value !== null) throw coded('INVALID_STEP', '该步骤不能携带填写内容。');

    const target = resolveTarget(step.target, step.type);
    if (step.type === 'FIND_ELEMENT') return { result: result('已在当前页面定位目标。') };

    if (step.type === 'SCROLL_TO') {
      if (step.target.kind === 'textbox') throw coded('INVALID_TARGET', '滚动目标必须是页面内容或链接。');
      await ensureUnobscured(target);
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const bounds = target.getBoundingClientRect();
      if (bounds.bottom < 0 || bounds.top > window.innerHeight) throw coded('SCROLL_UNVERIFIED', '无法确认目标已滚动到可见区域。', true, 'UNKNOWN');
      return { result: result('已滚动到目标位置。') };
    }

    if (step.type === 'CLICK_LINK') {
      if (step.target.kind !== 'link') throw coded('INVALID_TARGET', '点击步骤只能操作普通链接。');
      const link = ordinaryLink(target);
      const href = hrefFor(link);
      if (!href || (step.target.href !== null && step.target.href !== href)) throw coded('UNSAFE_LINK', '链接目标与已观察快照不一致。');
      await ensureUnobscured(link);
      if(hrefFor(link)!==href)throw coded('STALE_PAGE','链接在滚动期间变化，未执行。',true);
      ordinaryLink(link);
      const before = safeUrl(location.href);
      link.click();
      const expected = safeUrl(link.href);
      const hashTarget = new URL(link.href, location.href).hash || undefined;
      return {
        result: result('已请求打开同源链接，正在验证目标。', 'APPLIED'),
        navigation: { expectedHref: expected, oldUrl: before, ...(hashTarget ? { hashTarget } : {}) },
      };
    }

    if (step.type === 'FILL_TEXT') {
      if (step.target.kind !== 'textbox' || step.value === null || step.value.length === 0) throw coded('INVALID_FILL', '填写步骤格式无效。');
      if (!request.userConfirmedFill || request.fillPreview !== `将填写 ${step.value.length} 个字符（内容已隐藏）`) {
        throw coded('FILL_CONFIRMATION_REQUIRED', '普通文本填写需要用户预览确认，未执行。');
      }
      if (sensitiveValue(step.value) || sensitiveDescriptor(`${semanticName(target)} ${contextOf(target)}`) || !isAllowedTextbox(target)) {
        throw coded('SENSITIVE_FILL', '敏感值或敏感字段不能自动填写。');
      }
      await ensureUnobscured(target);
      noSubmitBriefly();
      setText(target, step.value);
      await new Promise<void>(ok=>setTimeout(ok,100));
      const actual=(target instanceof HTMLInputElement||target instanceof HTMLTextAreaElement)?target.value:null;
      if(actual!==step.value)throw coded('FILL_FAILED','填写内容未能通过字段真实回读。',false,'APPLIED');
      return {
        result: result('普通文本已填写并真实回读；Agent未执行提交。', 'APPLIED', {
          before: '字段原值未读取。',
          after: actual!,
        }),
      };
    }
    throw coded('INVALID_STEP', '不支持的页面动作，未执行。');
  }

  function requestIsValid(value: unknown): value is Request {
    if (!value || typeof value !== 'object') return false;
    const request = value as Partial<Request>;
    return request.channel === CHANNEL && typeof request.requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(request.requestId) &&
      (request.op === 'READ' || request.op === 'EXECUTE');
  }

  function failure(requestId: string, caught: unknown): Response {
    const issue = caught as Partial<{ code: string; message: string; retryable: boolean; effect: ActionResult['effect'] }>;
    const known = new Set(['STALE_PAGE', 'TARGET_NOT_FOUND', 'TARGET_AMBIGUOUS', 'TARGET_UNAVAILABLE', 'TARGET_OBSCURED', 'UNSAFE_LINK', 'UNSAFE_TARGET', 'SENSITIVE_TARGET', 'SENSITIVE_FILL', 'FILL_CONFIRMATION_REQUIRED', 'INVALID_FILL', 'INVALID_STEP', 'INVALID_TARGET', 'DANGEROUS_ACTION', 'SCROLL_UNVERIFIED', 'FILL_FAILED', 'INVALID_REQUEST']);
    const code = typeof issue.code === 'string' && known.has(issue.code) ? issue.code : 'PAGE_ACTION_FAILED';
    const message = typeof issue.message === 'string' && !sensitiveValue(issue.message)
      ? redact(issue.message, 240)
      : '页面动作未完成，请重新观察页面后重试。';
    return { channel: CHANNEL, requestId, ok: false, error: { code, message, effect: issue.effect ?? 'NOT_APPLIED', retryable: Boolean(issue.retryable) } };
  }

  const startObserver = () => {
    if (!document.documentElement) return;
    new MutationObserver(() => { version += 1; }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-label', 'aria-labelledby', 'href', 'disabled', 'hidden', 'style', 'class'] });
  };
  if (document.documentElement) startObserver();
  else document.addEventListener('DOMContentLoaded', startObserver, { once: true });

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (!requestIsValid(message)) return;
    const extensionRoot = chrome.runtime.getURL('');
    if (sender.id !== chrome.runtime.id || sender.tab || (sender.url && !sender.url.startsWith(extensionRoot))) return;
    const request = message;
    void (async () => {
      try {
        if (request.op === 'READ') {
          sendResponse({ channel: CHANNEL, requestId: request.requestId, ok: true, snapshot: snapshot() } satisfies Response);
          return;
        }
        if (!request.step) throw coded('INVALID_REQUEST', '缺少页面动作，未执行。');
        const output = await execute(request.step, request);
        sendResponse({ channel: CHANNEL, requestId: request.requestId, ok: true, ...output } satisfies Response);
      } catch (caught) {
        sendResponse(failure(request.requestId, caught));
      }
    })();
    return true;
  });
})();
