import { AgentError, StepSchema, type ElementInfo, type PageSnapshot, type Step, type Target } from '../shared/types';

const DANGEROUS_WORDS = /\b(delete|remove|destroy|erase|wipe|purchase|buy|pay|checkout|order|transfer|withdraw|wire|donate|subscribe|submit|send|publish|post|share|confirm|approve|apply|sign)\b|删除|移除|销毁|清空|购买|付款|支付|结账|下单|转账|提现吗|提现|捐款|订阅|提交|发送|发布|分享|确认|批准|申请|签署/i;
const SENSITIVE_WORDS = /\b(password|passcode|credential|secret|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|authorization|bearer|oauth|otp|one[ _-]?time|verification[ _-]?code|cvv|cvc|card[ _-]?number|credit[ _-]?card|debit[ _-]?card|ssn|social[ _-]?security|bank[ _-]?account|routing[ _-]?number|iban|wallet|private[ _-]?key)\b|密码|口令|凭证|密钥|令牌|验证码|验证代码|信用卡|银行卡|卡号|安全码|身份证|社保号|银行账户|开户行|私钥/i;
const SENSITIVE_VALUE = /\b(?:sk|rk|pk)_[A-Za-z0-9_-]{16,}\b|\b(?:Bearer\s+)?[A-Za-z0-9._~+/-]{24,}\b|\b(?:\d[ -]?){10,19}\b|\b\d{3}-?\d{2}-?\d{4}\b|\b[A-Z]\d{17}[0-9X]\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const SENSITIVE_QUERY = /(?:^|[?#&])(token|key|api[_-]?key|secret|password|auth|code|session|signature|email|phone|mobile|address)=/i;

function normalized(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

function reject(code: string, message: string, effect: 'NOT_APPLIED' | 'APPLIED' | 'UNKNOWN' = 'NOT_APPLIED'): never {
  throw new AgentError(code, message, effect);
}

function isSafeHttpUrl(value: string, base: string): URL | null {
  try {
    const url = new URL(value, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function namesMatch(target: Target, candidate: ElementInfo): boolean {
  const wanted = normalized(target.name);
  const actual = normalized(candidate.name);
  if (!wanted || !actual) return false;
  return target.exact ? wanted === actual : actual.includes(wanted);
}

function candidateFor(target: Target, snapshot: PageSnapshot): ElementInfo[] {
  return snapshot.elements.filter((element) => {
    if (element.kind !== target.kind || !namesMatch(target, element)) return false;
    if (target.href !== null && element.href !== target.href) return false;
    if(target.context && normalized(element.context??'')!==normalized(target.context))return false;
    return true;
  });
}

function assertTargetShape(target: Target): void {
  if (!target || typeof target.name !== 'string' || target.name.trim().length === 0) {
    reject('INVALID_TARGET', '操作目标不完整，未执行页面动作。');
  }
  if (target.name.length > 300 || (target.href !== null && target.href.length > 2000)) {
    reject('INVALID_TARGET', '操作目标超出允许长度，未执行页面动作。');
  }
  if (isSensitiveDescriptor(target.name)) {
    reject('SENSITIVE_TARGET', '目标涉及敏感字段，系统不会读取或填写该字段。');
  }
}

function assertSafeHref(href: string, snapshot: PageSnapshot): void {
  const url = isSafeHttpUrl(href, snapshot.url);
  if (!url || url.origin !== snapshot.origin || SENSITIVE_QUERY.test(url.search)) {
    reject('UNSAFE_LINK', '仅允许普通同源链接，已拒绝该链接。');
  }
  if(isDangerousUrl(url))reject('DANGEROUS_ACTION','链接地址可能触发外部影响操作，已拒绝。');
}

export function isDangerousUrl(url:URL):boolean {
  let route=url.pathname+url.search;
  try{route=decodeURIComponent(route);}catch{return true;}
  return /(?:^|[/?=&_-])(delete|remove|destroy|purchase|buy|pay|checkout|transfer|withdraw|submit|send|publish|logout|authorize|grant|revoke)(?:[/?=&_.-]|$)|删除|支付|提交|转账|发布/i.test(route);
}

/** True for credential/financial identifiers or values that must never enter page actions. */
export function isSensitiveText(text: string): boolean {
  return SENSITIVE_WORDS.test(text) || SENSITIVE_VALUE.test(text);
}

/** Used by both planner-facing policy and content-side checks for field labels and contexts. */
export function isSensitiveDescriptor(text: string): boolean {
  return SENSITIVE_WORDS.test(text) || /\b(email|e-mail|phone|mobile|tel|address|birth|birthday)\b|邮箱|邮件|手机|电话|住址|地址|生日/i.test(text);
}

/**
 * Enforces the narrow action vocabulary against the latest semantic snapshot.
 * It deliberately never accepts a CSS selector, XPath, ref, or arbitrary script.
 */
export function validateStep(step: Step, snapshot?: PageSnapshot): void {
  if (!step || typeof step !== 'object' || typeof step.id !== 'string' || !step.id.trim()) {
    reject('INVALID_STEP', '步骤格式无效，未执行页面动作。');
  }
  if (!StepSchema.safeParse(step).success)reject('INVALID_STEP','动作未通过严格Schema校验。');
  if (step.type!=='READ_PAGE' && DANGEROUS_WORDS.test(step.target?.name??'')) {
    reject('DANGEROUS_ACTION', '该步骤可能导致提交、交易或破坏性操作，已拒绝执行。');
  }

  const noTargetActions = step.type === 'READ_PAGE';
  if (noTargetActions) {
    if (step.target !== null || step.value !== null) {
      reject('INVALID_STEP', '读取页面步骤不能携带目标或填写内容。');
    }
    return;
  }

  if (step.target === null) reject('INVALID_TARGET', '该步骤缺少可验证的语义化目标。');
  assertTargetShape(step.target);

  if (step.type === 'FILL_TEXT') {
    if (step.target.kind !== 'textbox' || step.value === null || step.value.length === 0) {
      reject('INVALID_FILL', '填写步骤必须指定非空的普通文本框内容。');
    }
    if (isSensitiveText(step.value) || isSensitiveDescriptor(step.target.name)) {
      reject('SENSITIVE_FILL', '敏感值或敏感字段不能由自动化填写。');
    }
  } else if (step.value !== null) {
    reject('INVALID_STEP', '只有普通文本填写步骤可以携带填写内容。');
  }

  if (step.type === 'CLICK_LINK' && step.target.kind !== 'link') {
    reject('INVALID_TARGET', '点击步骤只能操作普通链接。');
  }
  if (step.type === 'SCROLL_TO' && step.target.kind === 'textbox') {
    reject('INVALID_TARGET', '滚动目标必须是可阅读的页面内容或链接。');
  }

  if (!snapshot) return;
  if (snapshot.origin !== new URL(snapshot.url).origin) {
    reject('INVALID_SNAPSHOT', '页面快照来源不一致，请重新观察页面。');
  }

  const candidates = candidateFor(step.target, snapshot);
  if (candidates.length === 0) {
    reject('TARGET_NOT_FOUND', '当前页面中未找到该语义化目标，请重新观察页面。');
  }
  if (candidates.length > 1) {
    reject('TARGET_AMBIGUOUS', '页面存在多个同名目标，需要用户澄清后才能继续。');
  }
  const candidate = candidates[0];
  if (isSensitiveDescriptor(`${candidate.name} ${candidate.context ?? ''}`)) {
    reject('SENSITIVE_TARGET', '目标涉及敏感字段，系统不会读取或操作该字段。');
  }

  if (step.type !== 'FIND_ELEMENT' && (!candidate.visible || candidate.disabled)) {
    reject('TARGET_UNAVAILABLE', '目标当前不可见或不可用，请重新观察页面。');
  }
  if (step.type === 'FILL_TEXT' && !candidate.fillable) {
    reject('INVALID_FILL', '目标不是允许填写的普通文本框。');
  }
  if (step.type === 'CLICK_LINK') {
    const href = step.target.href ?? candidate.href;
    if (!href) reject('UNSAFE_LINK', '链接没有可验证的普通同源地址。');
    assertSafeHref(href, snapshot);
  }
}
