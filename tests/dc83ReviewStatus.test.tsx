import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { i18nService } from '../src/renderer/services/i18n';
import type { TaskWorkerSubmission, TwinVerification } from '../src/renderer/types/longTermTask';
import TwinReview from '../src/renderer/components/longTermTasks/TwinReview';

const check={tool:'read',checkedAt:1,resultId:'r',observation:'Review text',passed:false,matched:false,toolError:false};
const report:TwinVerification={sessionId:'a',metabotId:1,reviewedAt:new Date(1).toISOString(),passed:false,
  requestMessageId:'origin', checks:[{...check,criterion:'Draft condition'},{...check,criterion:'Internal instruction'}]};
function view(fields: Partial<TwinVerification>) {
  const submission: TaskWorkerSubmission={workerMetabotId:3,workerSessionId:'w',submittedAt:report.reviewedAt,summary:'',
    blockers:[],artifacts:[],evidence:[],outcome:'ready_for_review',twinVerification:{...report,...fields}};
  return renderToStaticMarkup(<TwinReview submission={submission}/>);
}
test('DC-83: keep citation repair, returned work, legacy failures and invalidated reviews distinct', t=>{
  const before=i18nService.getLanguage();
  t.after(()=>i18nService.setLanguage(before,{persist:false}));
  i18nService.setLanguage('zh',{persist:false});
  const pending=view({failure:'correct_evidence'});
  assert.match(pending,/待 Twin 核对证据/);
  assert.match(pending,/Draft condition.*对照你的原始要求/);
  assert.doesNotMatch(pending,/需要返工|Internal instruction/);
  assert.match(view({failure:'rework'}),/需要返工/);
  assert.match(view({}),/复验未通过/);
  assert.match(view({failure:'correct_evidence',invalidatedAt:'yesterday'}),/复验已过期/);
  assert.match(view({requestMessageId:undefined}),/Internal instruction/);
  i18nService.setLanguage('en',{persist:false});
  assert.match(view({failure:'correct_evidence'}),/Twin to recheck evidence/);
  assert.match(view({failure:'rework'}),/Rework needed/);
});
