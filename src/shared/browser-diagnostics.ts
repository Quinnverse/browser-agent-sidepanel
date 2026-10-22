export const ENTRY_BINDING_KEY = 'browser-entry-binding';
export const BROWSER_DIAGNOSTICS_KEY = 'browser-diagnostics';
export type EntryBinding = {tabId:number;windowId:number;at:number};
type Detail = {tabId?:number;windowId?:number;ok?:boolean;code?:string;urlAvailable?:boolean;origin?:string;requestId?:string};
type Entry = Detail & {stage:string;at:number};
let pending:Promise<void>=Promise.resolve();
/** Metadata only: never accept task/page text, headers, credentials or raw API errors. */
export function browserTrace(stage:string,detail:Detail={}):void{
 const entry:Entry={stage:stage.slice(0,64),at:Date.now()};
 for(const key of ['tabId','windowId','ok','urlAvailable'] as const){const value=detail[key];if(value!==undefined)(entry as Record<string,unknown>)[key]=value;}
 if(detail.code&&/^[A-Z0-9_]{1,80}$/.test(detail.code))entry.code=detail.code;
 if(detail.requestId&&/^[a-z0-9-]{1,80}$/i.test(detail.requestId))entry.requestId=detail.requestId;
 if(detail.origin){try{const u=new URL(detail.origin);if(['http:','https:'].includes(u.protocol))entry.origin=u.origin;}catch{/* No raw URL is stored. */}}
 pending=pending.then(async()=>{const previous=await chrome.storage.session.get(BROWSER_DIAGNOSTICS_KEY);const rows=Array.isArray(previous[BROWSER_DIAGNOSTICS_KEY])?previous[BROWSER_DIAGNOSTICS_KEY]:[];await chrome.storage.session.set({[BROWSER_DIAGNOSTICS_KEY]:[...rows.slice(-95),entry]});}).catch(()=>{console.warn('[Browser Agent] DIAGNOSTICS_UNAVAILABLE');});
}
