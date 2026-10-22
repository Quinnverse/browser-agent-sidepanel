import { AgentError, emptyUsage, safeError, type ModelConfig, type TaskView, type PageSnapshot } from '../shared/types';
import { BrowserAdapter } from '../browser/adapter';
import { validateStep, isSensitiveText } from '../browser/policy';
import { OpenRouterClient } from '../model/openrouter';
import { Planner } from './planner';

export class AgentRuntime {
 view:TaskView={taskId:'',status:'IDLE',input:'',progress:[],usage:emptyUsage()};
 private controller:AbortController|null=null; private confirming:(()=>void)|null=null; private planner:Planner|null=null;
 constructor(private adapter:BrowserAdapter,private config:ModelConfig,private onChange:(view:TaskView)=>void){}
 private emit(){this.onChange({...this.view,progress:this.view.progress.map(x=>({...x})),usage:{...this.view.usage}});void this.checkpoint();}
 private async checkpoint(){if(typeof chrome==='undefined'||!chrome.storage?.session)return; const binding=this.adapter.getBinding(); await chrome.storage.session.set({'agent-checkpoint':{taskId:this.view.taskId,status:this.view.status,tabId:binding?.tabId,url:binding?.url,index:this.view.progress.findIndex(x=>x.status==='running'),steps:this.view.progress.map(x=>({id:x.step.id,status:x.status})),updatedAt:Date.now()}}).catch(()=>{});}
 private live(taskId=this.view.taskId,signal=this.controller?.signal){if(taskId!==this.view.taskId||signal?.aborted||this.view.status==='CANCELLED')throw new AgentError('CANCELLED','任务已取消，不再执行后续操作。');}
 async plan(input:string){if(['PLANNING','RUNNING','WAITING_CONFIRMATION'].includes(this.view.status))return;
  this.controller?.abort(); this.controller=new AbortController(); this.view={taskId:crypto.randomUUID(),status:'PLANNING',input:input.trim(),progress:[],usage:emptyUsage()};const taskId=this.view.taskId,signal=this.controller.signal;this.emit();
  try{if(!this.view.input||this.view.input.length>2000)throw new AgentError('INPUT','请输入不超过2000字的任务。'); if(isSensitiveText(input))throw new AgentError('SENSITIVE_DATA','任务含疑似敏感凭据，请删除密码、验证码或密钥后重试。');
   const snapshot=await this.adapter.bindCurrent(); this.live(taskId,signal);this.view.snapshot=snapshot;this.emit();
   this.planner=new Planner(new OpenRouterClient(this.config,this.view.usage));const plan=await this.planner.plan(input,snapshot,signal);this.live(taskId,signal);
   for(const step of plan.steps)validateStep(step,snapshot);
   if(plan.status==='ready'&&(!plan.steps.length||!plan.steps.some(s=>s.type==='READ_PAGE')))throw new AgentError('INVALID_PLAN','计划必须包含真实页面读取和结果检查，请重新规划。');
   if(new Set(plan.steps.map(s=>s.id)).size!==plan.steps.length)throw new AgentError('INVALID_PLAN','模型步骤编号重复，计划已拒绝。');
   this.view.plan=plan;this.view.progress=plan.steps.map(step=>({step,status:'pending'}));
   this.view.status=plan.status==='ready'?'READY':plan.status==='clarify'?'WAITING_INPUT':'FAILED';
   if(plan.status==='refused')this.view.error={code:'POLICY_DENIED',message:plan.summary||'该任务超出安全操作范围。'}; this.emit();
  }catch(e){if(this.view.taskId===taskId)this.fail(e);}
 }
 async run(){if(this.view.status!=='READY'||!this.view.plan||!this.planner)return; this.controller=new AbortController();const taskId=this.view.taskId,signal=this.controller.signal;this.view.status='RUNNING';this.emit();
  try{const before=await this.adapter.read(signal);if(this.view.snapshot&&(before.tabId!==this.view.snapshot.tabId||before.documentId!==this.view.snapshot.documentId))throw new AgentError('PAGE_CHANGED','计划预览后页面已变化，请重新规划。');
   for(const p of this.view.progress){this.live(taskId,signal);const current=await this.adapter.read(signal);validateStep(p.step,current);
    if(p.step.type==='FILL_TEXT'){this.view.status='WAITING_CONFIRMATION';p.status='running';p.detail='请核对字段与填写内容；不会自动提交。';this.emit();await this.waitForFill();this.live(taskId,signal);this.view.status='RUNNING';}
    p.status='running';p.detail='正在执行并核对页面状态…';this.emit();
    const result=await this.adapter.execute(p.step,signal);this.live(taskId,signal); if(!result.ok)throw new AgentError('ACTION_FAILED',result.message,result.effect);
    const after=await this.adapter.read(signal);this.live(taskId,signal);
    if(after.tabId!==current.tabId)throw new AgentError('WRONG_TAB','目标标签页不一致，后续操作已停止。','UNKNOWN');
    if(p.step.type==='CLICK_LINK'){if(after.origin!==current.origin)throw new AgentError('PERMISSION_LOST','页面跳转到其他网站，请重新授权。','UNKNOWN');const expected=p.step.target?.href;
     const changed=after.documentId!==current.documentId||after.url!==current.url||after.version!==current.version;
     if(!changed)throw new AgentError('POSTCONDITION','点击已派发，但页面没有预期变化。','UNKNOWN');
     if(expected){const url=new URL(expected,current.url);if(new URL(after.url).pathname!==url.pathname)throw new AgentError('POSTCONDITION','实际到达的页面与预览链接不符，请检查页面。','UNKNOWN');}
    }
    if(p.step.type==='FILL_TEXT'&&result.after!==p.step.value)throw new AgentError('FILL_MISMATCH','字段回读与填写内容不一致。','APPLIED');
    p.status='verified';p.detail=result.message;this.view.snapshot=after;this.emit();
   }
   this.live(taskId,signal);const snapshot=await this.adapter.read(signal);this.view.snapshot=snapshot;
   const verdict=await this.planner.finish(this.view.input,this.view.plan,snapshot,this.view.progress,signal);this.live(taskId,signal);
   const corpus=[snapshot.text,snapshot.title,snapshot.url,...snapshot.elements.flatMap(e=>[e.name,e.context??'',e.href??''])].join('\n').replace(/\s+/g,' ');
   if(verdict.achieved&&(!verdict.evidence.length||verdict.evidence.some(x=>!corpus.includes(x.replace(/\s+/g,' ')))))throw new AgentError('UNVERIFIED_RESULT','模型结果缺少可回读的页面依据，不能确认任务成功。');
   this.view.result=verdict;this.view.status=verdict.achieved?'COMPLETED':'FAILED';if(!verdict.achieved)this.view.error={code:'GOAL_NOT_MET',message:verdict.reason||'操作结束，但尚未验证用户目标。'};this.emit();
  }catch(e){if(this.view.taskId===taskId)this.fail(e);}
 }
 private waitForFill():Promise<void>{return new Promise((resolve,reject)=>{const signal=this.controller!.signal;const done=()=>{signal.removeEventListener('abort',abort);this.confirming=null;resolve();};const abort=()=>{this.confirming=null;reject(new AgentError('CANCELLED','填写已取消。'));};this.confirming=done;signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});}
 confirmStep(){if(this.view.status==='WAITING_CONFIRMATION'&&this.confirming)this.confirming();}
 cancel(){this.controller?.abort();this.confirming=null;if(['PLANNING','READY','RUNNING','WAITING_CONFIRMATION','WAITING_INPUT'].includes(this.view.status)){for(const p of this.view.progress)if(p.status==='running'){p.status='unknown';p.detail='取消时该步可能已发生，请检查页面；不会自动撤销。';}this.view.status='CANCELLED';this.view.error={code:'CANCELLED',message:'已取消，不再派发后续操作。已发生的操作不会自动撤销。'};this.emit();}}
 async retry(){if(['FAILED','CANCELLED','INTERRUPTED','WAITING_INPUT'].includes(this.view.status))await this.plan(this.view.input);}
 private fail(e:unknown){const error=safeError(e);if(error.code==='CANCELLED'||this.controller?.signal.aborted){this.cancel();return;}for(const p of this.view.progress)if(p.status==='running'){p.status=error.effect==='UNKNOWN'?'unknown':'failed';p.detail=error.message;}this.view.status='FAILED';this.view.error={code:error.code,message:error.message};this.emit();}
}
