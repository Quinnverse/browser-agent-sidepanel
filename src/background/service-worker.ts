import {browserTrace,ENTRY_BINDING_KEY,type EntryBinding} from '../shared/browser-diagnostics';
const setup=async()=>{
 await chrome.storage.session.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
 await chrome.sidePanel.setPanelBehavior({openPanelOnActionClick:false});
 browserTrace('ENTRY_SETUP',{ok:true});
};
const initialize=()=>{void setup().catch(()=>browserTrace('ENTRY_SETUP',{ok:false,code:'ENTRY_SETUP_FAILED'}));};
chrome.runtime.onInstalled.addListener(initialize);chrome.runtime.onStartup.addListener(initialize);initialize();
chrome.action.onClicked.addListener(tab=>{
 if(typeof tab.id!=='number'||typeof tab.windowId!=='number'){browserTrace('ACTION_RECEIVED',{ok:false,code:'NO_ACTION_TAB'});return;}
 const target:EntryBinding={tabId:tab.id,windowId:tab.windowId,at:Date.now()};
 browserTrace('ACTION_RECEIVED',{tabId:target.tabId,windowId:target.windowId,urlAvailable:!!tab.url});
 // Call open immediately in the original action gesture; never await storage first.
 const opening=chrome.sidePanel.open({tabId:target.tabId,windowId:target.windowId});
 void chrome.storage.session.set({[ENTRY_BINDING_KEY]:target}).then(()=>{
  browserTrace('ENTRY_TARGET_STORED',{tabId:target.tabId,windowId:target.windowId,ok:true});
  void chrome.runtime.sendMessage({type:'BROWSER_ENTRY_TARGET',tabId:target.tabId,windowId:target.windowId}).catch(()=>{});
 }).catch(()=>browserTrace('ENTRY_TARGET_STORED',{ok:false,code:'ENTRY_STORAGE_FAILED'}));
 void opening.then(()=>browserTrace('PANEL_OPEN',{tabId:target.tabId,windowId:target.windowId,ok:true})).catch(caught=>{
  const text=caught instanceof Error?caught.message:'';
  const code=/user gesture/i.test(text)?'PANEL_USER_GESTURE_REQUIRED':/no.*side.?panel|not enabled/i.test(text)?'PANEL_NOT_CONFIGURED':/no.*window|no.*tab/i.test(text)?'PANEL_TARGET_GONE':'PANEL_OPEN_FAILED';
  browserTrace('PANEL_OPEN',{tabId:target.tabId,windowId:target.windowId,ok:false,code});
 });
});
chrome.tabs.onRemoved.addListener(tabId=>{void chrome.storage.session.get(ENTRY_BINDING_KEY).then(value=>{if(value[ENTRY_BINDING_KEY]?.tabId===tabId)return chrome.storage.session.remove(ENTRY_BINDING_KEY);}).catch(()=>{});void chrome.runtime.sendMessage({type:'BROWSER_TAB_REMOVED',tabId}).catch(()=>{});});
chrome.tabs.onUpdated.addListener((tabId,change)=>{if(change.status==='loading')void chrome.runtime.sendMessage({type:'BROWSER_TAB_LOADING',tabId}).catch(()=>{});});
