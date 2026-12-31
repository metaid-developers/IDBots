import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CoworkSession } from '../src/renderer/types/cowork';
import { BotWorksPane } from '../src/renderer/features/botBrowser/BotWorksPane';
import { WorkbenchLinkContext, useWorkbenchLink } from '../src/renderer/features/botBrowser/WorkbenchLinkContext';

test('the initial pane consumes no space, starts no browser or stage, and cannot show a stale transcript', () => {
  const owner={sessionId:'1',metabotId:1};
  const session={id:'1',title:'sensitive title'} as CoworkSession;
  const html=renderToStaticMarkup(<BotWorksPane owner={owner} session={session} isStreaming={false}
    onOpenChange={()=>{}} onQuote={()=>{}} stage={()=> <span>Mounted visual</span>}
    browserActivity={<span>Preview activity</span>} />);
  assert.match(html,/hidden=""/);
  assert.match(html,/display:none/);
  assert.doesNotMatch(html,/iframe|bw-seam|sensitive title|Mounted visual|Preview activity/);
});

test('nested message content uses its owner while siblings keep the default destination', () => {
  const open = () => {};
  const Probe=()=><span>{useWorkbenchLink()===open?'workbench':'default'}</span>;
  assert.equal(renderToStaticMarkup(<><Probe/><WorkbenchLinkContext.Provider value={open}><Probe/></WorkbenchLinkContext.Provider><Probe/></>),
    '<span>default</span><span>workbench</span><span>default</span>');
});
