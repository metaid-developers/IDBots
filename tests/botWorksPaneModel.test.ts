import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampSplit, commandPresentation, createPaneMemory, initialPane, isWorkbenchUri, rememberTabs,
  restoreTabs, workbenchOwner, ownsWorkbenchLinks,
} from '../src/renderer/features/botBrowser/botWorksPaneModel';
import type { CoworkSession } from '../src/renderer/types/cowork';

const session = { id:'a', metabotId:2, sessionType:'standard' } as CoworkSession;
const actor = {id:2, metabot_type:'worker', enabled:true};
const owner = {sessionId:'a',metabotId:2};

test('only an enabled owner of a direct professional chat gets a workbench',()=>{
  assert.deepEqual(workbenchOwner(session,actor),owner);
  const twin = {...actor,metabot_type:'twin'};
  assert.deepEqual(workbenchOwner(session,twin),owner);
  assert.equal(workbenchOwner(session,{...twin,enabled:false}),null);
  assert.equal(workbenchOwner({...session,sessionType:'browser'},twin),null);
  assert.equal(workbenchOwner({...session,assistantMode:true},twin),null);
  for (const patch of [{sessionType:'browser'}, {assistantMode:true},{autoOrigin:'scheduled'},
    {sessionType:'a2a'}, {hiddenFromSessionList:true}, {imChannel:'qq'}, {imConversationId:'remote'}, {metabotId:3}, {peerGlobalMetaId:'remote'}]) {
    assert.equal(workbenchOwner({...session,...patch} as CoworkSession,actor),null);
  }
  for (const patch of [{enabled:false},{id:3},{metabot_type:'welcome'},{metabot_type:'unknown'}]) {
    assert.equal(workbenchOwner(session,{...actor,...patch}),null);
  }
});
test('a pending, mismatched or disabled local identity never passes links back to Studio', () => {
  for (const candidate of [null, {...actor,id:77,metabot_type:'welcome'}, {...actor,enabled:false,metabot_type:'twin'}, actor]) {
    assert.equal(ownsWorkbenchLinks(session,candidate),true);
  }
  assert.equal(ownsWorkbenchLinks(session,{...actor,metabot_type:'welcome'}),false);
  assert.equal(ownsWorkbenchLinks({...session,sessionType:'browser'},actor),false);
  assert.equal(ownsWorkbenchLinks({...session,hiddenFromSessionList:true},actor),false);
});
test('pane memory restores A after B without leaking to another bot or chat',()=>{
  const store = createPaneMemory(2);
  const state={...initialPane(),open:true,zoom:120};
  store.set(owner,state);
  store.set({...owner,sessionId:'b'},initialPane());
  assert.deepEqual(store.get(owner),state);
  assert.equal(store.get({...owner,metabotId:3}).open,false);
  assert.equal(store.get({...owner,sessionId:'b'}).zoom,100);
  store.set({...owner,sessionId:'c'},initialPane());
  assert.equal(store.get(owner).open,false);
});
test('split retains both columns even on a narrow desktop and never borrows the list width',()=>{
  for(const width of [350,500,760,1200,1900]) {
    for(const ratio of [-1,.2,.53,.8,3]) {
      const pane = clampSplit(ratio,width);
      assert.ok(pane>0 && pane<width-5);
      if(width>690)assert.ok(pane>=294 && width-pane>=340);
    }
  }
});
test('a hidden or background page cannot be mistaken for the page in front',()=>{
  assert.equal(commandPresentation({action:'open-tab'},false),'show');
  assert.equal(commandPresentation({action:'switch-tab',background:true},false),'unavailable');
  assert.equal(commandPresentation({action:'navigate-tab',activate:false},false),'unavailable');
  assert.equal(commandPresentation({action:'get-tabs'},false),'empty');
  assert.equal(commandPresentation({action:'get-content'},false),'unavailable');
  assert.equal(commandPresentation({action:'get-content'},true),'current');
});
test('a deleted preview never prevents restoring the next working tab', async () => {
  const calls: string[] = [];
  const tabs = ['removed','current'].map(name => ({uri:'preview-file://localhost/'+name+'.pdf',title:name,isActive:false}));
  await restoreTabs(tabs, async command => {
    calls.push(command.action);
    if (command.uri === tabs[0].uri) throw new Error('file not found');
    return {action:command.action, tabs:[], activeTab:null};
  });
  assert.deepEqual(calls,['navigate-tab','navigate-tab']);
});
test('restore only supported tabs, and select by new id, not the previous session id',async()=>{
  const tabs = rememberTabs(['metaid://abc','preview-metaapp://localhost/a.html','https://example.org'].map((uri,id)=>({uri,id,title:null,isActive:id===0})));
  assert.equal(tabs.length,2);
  assert.equal(isWorkbenchUri('javascript:alert(1)'),false);
  const calls: string[]=[];
  await restoreTabs(tabs,async cmd=>{
    calls.push(cmd.action+':'+(cmd.tabId??''));
    return { action:cmd.action,tabs:[],activeTab:null,openedTabId:40+calls.length };
  });
  assert.deepEqual(calls,['navigate-tab:','open-tab:','switch-tab:41']);
});
