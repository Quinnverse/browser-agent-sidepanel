import { z } from 'zod';
export const TargetSchema=z.object({kind:z.enum(['link','textbox','heading','text']),name:z.string().min(1).max(300),exact:z.boolean(),href:z.string().max(2000).nullable(),context:z.string().max(160).nullable().optional()}).strict();
export const StepSchema=z.object({id:z.string().min(1).max(40),type:z.enum(['READ_PAGE','FIND_ELEMENT','SCROLL_TO','CLICK_LINK','FILL_TEXT']),label:z.string().min(1).max(300),target:TargetSchema.nullable(),value:z.string().max(2000).nullable(),expectation:z.string().max(500)}).strict();
export const PlanSchema=z.object({status:z.enum(['ready','clarify','refused']),goal:z.string().max(2000),summary:z.string().max(1000),question:z.string().max(500).nullable(),steps:z.array(StepSchema).max(12),successCriteria:z.array(z.string().max(400)).max(8)}).strict();
export const VerdictSchema=z.object({achieved:z.boolean(),summary:z.string().max(2500),evidence:z.array(z.string().max(800)).max(8),reason:z.string().max(500).nullable()}).strict();
export type Target=z.infer<typeof TargetSchema>; export type Step=z.infer<typeof StepSchema>; export type Plan=z.infer<typeof PlanSchema>; export type Verdict=z.infer<typeof VerdictSchema>;
export interface ElementInfo {ref:string;kind:Target['kind'];name:string;href?:string;visible:boolean;disabled:boolean;fillable?:boolean;context?:string;}
export interface PageSnapshot {tabId:number;url:string;title:string;origin:string;documentId:string;version:number;snapshotId:string;text:string;elements:ElementInfo[];truncated:boolean;capturedAt:number;}
export interface ActionResult {ok:boolean;effect:'NOT_APPLIED'|'APPLIED'|'UNKNOWN';message:string;before?:string;after?:string;url?:string;targetName?:string;}
export interface ModelInfo {id:string;name:string;context_length:number;supported_parameters:string[];pricing:{prompt:string;completion:string;request?:string};reasoning?:{mandatory:boolean;supported_efforts?:string[]};}
export interface ModelConfig {apiKey:string;model:string;timeoutMs:number;maxOutputTokens:number;budgetUSD:number;maxCalls:number;mode:'auto'|'strict'|'validated';consent:boolean;}
export const DEFAULT_CONFIG:ModelConfig={apiKey:'',model:'',timeoutMs:30000,maxOutputTokens:3072,budgetUSD:0.05,maxCalls:6,mode:'auto',consent:false};
export interface Usage {calls:number;costUSD:number;reservedUSD:number;promptTokens:number;completionTokens:number;}
export type TaskStatus='IDLE'|'PLANNING'|'WAITING_INPUT'|'READY'|'RUNNING'|'WAITING_CONFIRMATION'|'INTERRUPTED'|'FAILED'|'CANCELLED'|'COMPLETED';
export interface StepProgress {step:Step;status:'pending'|'running'|'verified'|'failed'|'unknown';detail?:string;}
export interface TaskView {taskId:string;status:TaskStatus;input:string;plan?:Plan;snapshot?:PageSnapshot;progress:StepProgress[];result?:Verdict;error?:{code:string;message:string};usage:Usage;}
export class AgentError extends Error {constructor(public code:string,message:string,public effect:ActionResult['effect']='NOT_APPLIED',public retryable=false){super(message);this.name='AgentError';}}
export const emptyUsage=():Usage=>({calls:0,costUSD:0,reservedUSD:0,promptTokens:0,completionTokens:0});
export function safeError(e:unknown):AgentError {return e instanceof AgentError?e:new AgentError('INTERNAL','操作未完成，请重新观察页面后重试。','UNKNOWN');}
