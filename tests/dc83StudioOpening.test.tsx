import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CoworkMessage } from '../src/renderer/types/cowork';
import { delegatedOpenings, StudioOpeningRecap } from '../src/renderer/features/botBrowser/studioOpeningRecap';
import { filterVisiblePanelMessages } from '../src/renderer/features/botBrowser/BotBrowserCoworkPanel';

const msg = (id:string, type:CoworkMessage['type'], metadata:CoworkMessage['metadata']={}, content='Text'):CoworkMessage =>
  ({id, type, metadata, timestamp:1, content});
const user = msg('request','user');
const opening = msg('first','assistant',{narration:true,ownerUpdateKind:'opening'},'I will check both inputs.');
const delegate = msg('call','tool_use',{toolName:'local_worker_delegate',toolUseId:'w'});
const result = msg('result','tool_result',{toolUseId:'w',isError:false});
const final = msg('second','assistant',{isFinal:true},'I assigned the two checks.');
const hidden = msg('hidden','assistant',{isThinking:true});
const turn = [user,hidden,opening,delegate,result,hidden,final];

test('DC-83: compact only the host opening on a settled delegation, keeping the transcript order and quote targets',()=>{
  const before=structuredClone(turn);
  assert.deepEqual([...delegatedOpenings(turn)],['first']);
  assert.deepEqual(filterVisiblePanelMessages(turn).map(m=>m.id),['request','first','second']);
  assert.deepEqual(turn,before);
  const render=(reading:boolean)=>renderToStaticMarkup(
    <StudioOpeningRecap reading={reading} label="Initial plan"><p data-panel-message-id={opening.id}>{opening.content}</p></StudioOpeningRecap>);
  assert.match(render(false),/<details class=.*<summary.*Initial plan.*data-panel-message-id="first".*check both inputs/);
  assert.match(render(true),/<details open=/);
});

test('do not suppress an interruption, other turn, newer owner update or unconfirmed delegation',()=>{
  for(const extra of [
    user, msg('divider','system'), msg('error','tool_result',{isError:true}),
    msg('request2','user',{origin:'heartbeat'}), msg('pending','tool_use',{toolName:'local_worker_delegate',toolUseId:'x'}),
    ...(['problem','waiting','milestone','opening'] as const).map(ownerUpdateKind=>msg('update','assistant',{narration:true,ownerUpdateKind})),
  ]) assert.equal(delegatedOpenings([...turn.slice(0,-1),extra,final]).size,0,extra.id);
  for(const row of [
    turn.slice(0,-1),turn.slice(1),[user,opening,result,final],[user,opening,delegate,final],
    [user,opening,delegate,msg('error','tool_result',{toolUseId:'w',isError:true}),final],
    [user,{...opening,content:'See [the plan](file.html)'},delegate,result,final],
    [user,opening,delegate,result,{...final,content:'Choose A?'}],
    [user,opening,delegate,result,msg('s','assistant',{isFinal:true,isStreaming:true})],
    [user,opening,delegate,result,msg('f','assistant',{isFinal:true,finalizationFallback:true})],
    [user,opening,delegate,result,msg('z','assistant',{isFinal:true},' ')],
  ]) assert.equal(delegatedOpenings(row).size,0);
  assert.deepEqual([...delegatedOpenings([...turn,user,opening])],['first']);
});
