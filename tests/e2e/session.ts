import {launch,startFixture,panelFor,fixtureURL,sessionProfile} from './harness';
const server=await startFixture();const {context,cdp,extensionId,version}=await launch(sessionProfile);
const page=context.pages()[0]||await context.newPage();await page.goto(fixtureURL);
const s=await context.newCDPSession(page);const {targetInfo}=await s.send('Target.getTargetInfo');
const targets=await cdp.send('Target.getTargets',{filter:[{type:'tab',exclude:false},{exclude:false}]});const tab=targets.targetInfos.find((x:any)=>x.type==='tab'&&x.url===page.url());
const panel=await panelFor(cdp,extensionId,tab?.targetId??targetInfo.targetId);
console.log(JSON.stringify({ready:true,browser:version.product,extensionId,panelType:panel.type,fixture:fixtureURL}));
process.on('SIGINT',async()=>{cdp.close();await context.close();server.close();process.exit(0)});
await new Promise<void>(()=>{});
