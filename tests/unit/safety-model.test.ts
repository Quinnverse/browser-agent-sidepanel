import {afterEach,describe,it,expect,vi} from 'vitest';
import {validateStep,isSensitiveText} from '../../src/browser/policy';
import {OpenRouterClient} from '../../src/model/openrouter';
import {DEFAULT_CONFIG,type Step,type PageSnapshot} from '../../src/shared/types';
const snapshot:PageSnapshot={tabId:1,url:'https://example.test/',origin:'https://example.test',title:'Test',text:'Public',documentId:'doc',snapshotId:'doc:0',version:0,elements:[{ref:'a',kind:'link',name:'详情',href:'https://example.test/detail',visible:true,disabled:false},{ref:'b',kind:'textbox',name:'备注',visible:true,disabled:false,fillable:true}],truncated:false,capturedAt:0};
const step:Step={id:'one',type:'CLICK_LINK',target:{kind:'link',name:'详情',exact:true,href:null},label:'打开详情',value:null,expectation:'页面变化'};
afterEach(()=>vi.unstubAllGlobals());
describe('独立安全策略',()=>{
 it('普通同源链接可验证',()=>expect(()=>validateStep(step,snapshot)).not.toThrow());
 it('不存在目标不猜测',()=>expect(()=>validateStep({...step,target:{...step.target!,name:'缺失'}},snapshot)).toThrow());
 it('同名歧义不取第一个',()=>expect(()=>validateStep(step,{...snapshot,elements:[...snapshot.elements,snapshot.elements[0]]})).toThrow());
 it('跨源链接不执行',()=>expect(()=>validateStep(step,{...snapshot,elements:[{...snapshot.elements[0],href:'https://external.test'}]})).toThrow());
 it('危险目标不执行',()=>expect(()=>validateStep({...step,target:{...step.target!,name:'支付'}},snapshot)).toThrow());
 it('敏感字段不填写',()=>expect(()=>validateStep({...step,type:'FILL_TEXT',target:{kind:'textbox',name:'密码',exact:true,href:null},value:'test'},snapshot)).toThrow());
 it('普通文本填写通过',()=>expect(()=>validateStep({...step,type:'FILL_TEXT',target:{kind:'textbox',name:'备注',exact:true,href:null},value:'普通测试'},snapshot)).not.toThrow());
 it('凭据文字被识别',()=>expect(isSensitiveText('password=unit-protected-value')).toBe(true));
});
describe('模型错误处理（模拟HTTP单元测试，非真实模型E2E）',()=>{
 const cfg={...DEFAULT_CONFIG,apiKey:'unit-test-not-a-real-key',consent:true,model:'unit/model'};
 for(const [status,code] of [[401,'AUTH_INVALID'],[402,'CREDIT_REQUIRED'],[403,'ACCESS_DENIED'],[404,'MODEL_NOT_FOUND'],[429,'RATE_LIMIT'],[503,'PROVIDER_UNAVAILABLE']] as const){it(`HTTP ${status}产生明确错误且不回显正文`,async()=>{vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('PROTECTED_ERROR_BODY',{status})));await expect(new OpenRouterClient(cfg).testConnection()).rejects.toMatchObject({code});});}
 it('网络失败与鉴权失败区分',async()=>{vi.stubGlobal('fetch',vi.fn().mockRejectedValue(new Error('PRIVATE_DETAIL')));await expect(new OpenRouterClient(cfg).testConnection()).rejects.toMatchObject({code:'NETWORK_ERROR'});});
 it('未同意页面外发时不发请求',async()=>{const f=vi.fn();vi.stubGlobal('fetch',f);await expect(new OpenRouterClient({...cfg,consent:false}).listModels()).rejects.toMatchObject({code:'CONSENT_REQUIRED'});expect(f).not.toHaveBeenCalled();});
 it('取消请求不发网络',async()=>{const f=vi.fn();vi.stubGlobal('fetch',f);const c=new AbortController();c.abort();await expect(new OpenRouterClient(cfg).listModels(c.signal)).rejects.toMatchObject({code:'CANCELLED'});expect(f).not.toHaveBeenCalled();});
});
