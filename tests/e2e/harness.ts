import {chromium,type BrowserContext} from 'playwright';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {resolve} from 'node:path';
export const root=resolve(process.cwd());
export const testOutput=resolve(root,'outputs/r2-evidence');
export const fixtureURL='http://127.0.0.1:'+String(process.env.AGENT_FIXTURE_PORT||4387);
export const sessionProfile=process.env.AGENT_SESSION_PROFILE||'r2-session';
export class CDP {
 private ws:WebSocket; private next=0;private events=new Set<(event:any)=>void>();private pending=new Map<number,{resolve:(x:any)=>void;reject:(x:any)=>void}>();
 constructor(url:string){this.ws=new WebSocket(url);this.ws.addEventListener('message',e=>{const m=JSON.parse(String(e.data));if(m.id){const p=this.pending.get(m.id);if(p){this.pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}}else{for(const listener of this.events)listener(m);}});}
 onEvent(handler:(event:any)=>void){this.events.add(handler);return()=>this.events.delete(handler);}
 async ready(){if(this.ws.readyState===WebSocket.OPEN)return;await new Promise<void>((ok,no)=>{this.ws.addEventListener('open',()=>ok(),{once:true});this.ws.addEventListener('error',()=>no(new Error('CDP连接失败')),{once:true});});}
 async send(method:string,params:Record<string,unknown>={},sessionId?:string):Promise<any>{await this.ready();const id=++this.next;return new Promise((resolve,reject)=>{this.pending.set(id,{resolve,reject});this.ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});}
 async eval(sessionId:string,expression:string,userGesture=false){const r=await this.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture},sessionId);if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value;}
 close(){this.ws.close();}
}
export async function startFixture():Promise<Server>{const html=await readFile(resolve(root,'tests/fixtures/form.html'),'utf8');const server=createServer((req,res)=>{res.setHeader('Content-Type','text/html;charset=utf-8');if(req.url?.startsWith('/details'))res.end('<!doctype html><title>详情验证页</title><h1>真实导航已经到达详情</h1><p>结果验证标记：DETAIL_VERIFIED</p>');else res.end(html);});await new Promise<void>(ok=>server.listen(Number(new URL(fixtureURL).port),'127.0.0.1',ok));return server;}
export async function ensureFixture():Promise<Server|null>{try{const r=await fetch(fixtureURL,{signal:AbortSignal.timeout(1000)});if(r.ok&&(await r.text()).includes('独立受控表单测试'))return null;throw Error('受控页端口被其他服务占用');}catch(e){if(e instanceof Error&&e.message.includes('占用'))throw e;return startFixture();}}
export async function launch(profile='chrome-e2e'):Promise<{context:BrowserContext;cdp:CDP;extensionId:string;version:any}>{
 const dir=resolve(root,'.work',profile);await mkdir(dir,{recursive:true});await mkdir(resolve(root,'.work/debug'),{recursive:true});await mkdir(resolve(testOutput,'results'),{recursive:true});await mkdir(resolve(testOutput,'screenshots'),{recursive:true});const executable=process.env.CHROME_EXECUTABLE||resolve(root,'.work/tools/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
 const context=await chromium.launchPersistentContext(dir,{executablePath:executable,headless:false,viewport:null,args:[`--disable-extensions-except=${resolve(root,'outputs/chrome-agent')}`,`--load-extension=${resolve(root,'outputs/chrome-agent')}`,'--enable-unsafe-extension-debugging','--remote-debugging-port=0','--window-size=1400,1000','--no-first-run','--no-default-browser-check']});
 let sw=context.serviceWorkers()[0];if(!sw)sw=await context.waitForEvent('serviceworker',{timeout:15000});const extensionId=new URL(sw.url()).host;
 let initialized=false;
 for(let i=0;i<50;i++){
  initialized=await sw.evaluate(async()=>{const data=await chrome.storage.session.get('browser-diagnostics');return (data['browser-diagnostics']||[]).some((x:any)=>x.stage==='ENTRY_SETUP'&&x.ok);}).catch(()=>false);
  if(initialized)break;await new Promise(ok=>setTimeout(ok,100));
 }
 if(!initialized)throw Error('生产入口初始化未完成；测试不会覆盖设置或预授予权限。');
 const active=await readFile(resolve(dir,'DevToolsActivePort'),'utf8');const [port,path]=active.trim().split('\n');const cdp=new CDP(`ws://127.0.0.1:${port}${path}`);await cdp.ready();const version=await cdp.send('Browser.getVersion');await writeFile(resolve(root,`.work/debug/${profile}-session.json`),JSON.stringify({port,path,extensionId,profile:dir,version},null,2));return{context,cdp,extensionId,version};
}
export async function panelFor(cdp:CDP,extensionId:string,targetId:string){await cdp.send('Extensions.triggerAction',{id:extensionId,targetId});for(let i=0;i<40;i++){const r=await cdp.send('Target.getTargets');const panel=r.targetInfos.find((x:any)=>x.url===`chrome-extension://${extensionId}/sidepanel.html`&&x.type!=='service_worker');if(panel){const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:panel.targetId,flatten:true});await cdp.send('Runtime.enable',{},sessionId);return{sessionId,targetId:panel.targetId,type:panel.type};}await new Promise(ok=>setTimeout(ok,150));}throw new Error('真实Side Panel目标未出现');}
export async function waitFor(cdp:CDP,sid:string,expression:string,timeout=45000){const start=Date.now();while(Date.now()-start<timeout){const value=await cdp.eval(sid,expression);if(value)return value;await new Promise(ok=>setTimeout(ok,200));}throw new Error('等待页面状态超时');}
export async function fill(cdp:CDP,sid:string,selector:string,value:string){await cdp.eval(sid,`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('输入框未找到');el.focus();el.select();return true})()`);await cdp.send('Input.insertText',{text:value},sid);}
export async function clickText(cdp:CDP,sid:string,text:string){await waitFor(cdp,sid,`(()=>{const list=[...document.querySelectorAll('button')].filter(x=>x.textContent?.trim()===${JSON.stringify(text)});return list.length===1&&!list[0].disabled})()`,10000);await cdp.eval(sid,`(()=>{const list=[...document.querySelectorAll('button')].filter(x=>x.textContent?.trim()===${JSON.stringify(text)});if(list.length!==1)throw Error('按钮不唯一: '+${JSON.stringify(text)});if(list[0].disabled)throw Error('按钮禁用');list[0].click();return true})()`,true);}
