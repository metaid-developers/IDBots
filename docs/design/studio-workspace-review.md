# Studio and BotWorks review guide

This draft is the reference for three independently reviewable changes. Its only file is this guide. Use the linked pull requests in the draft description for code review. The combined preview is for checking interoperability.

## Start with the user journey

A person asks the Twin to delegate a small local report, leaves while two workers are active and returns after the app restarts. The person should be able to answer three questions without reading every worker conversation.

| Question | Where to look | Review scope |
| --- | --- | --- |
| Can I leave while work continues? | Task state, persisted review scope and restart handling | 1 · Twin verification |
| What changed, and can I trust the result? | Task board, process history and the delivery evidence | 2 · Activity Center |
| Do I need to act, and where do I return? | Notification destination, Studio history and the active browser or stage | 3 · Workspace experience |

## 1 · Twin verification and recovery

Use a local HTML report with an inclusive cutoff and a reference to the wrong table column. The worker can claim success while its output still violates the request.

- Check the requested result against the final artifact, including the input immediately on either side of the cutoff.
- Change a submitted file after review. The old approval must not authorize a different version or cover a different set of workers.
- Restart between submission and review. Resume unfinished verification, preserve the original authority and avoid submitting the work twice.
- Keep an unresolved owner decision pending until the owner acts. A completed worker run alone does not establish acceptance.

## 2 · Shared activity projection

Follow one goal through two worker attempts, a retry and an owner decision. Check that each view answers its own question.

- The task board represents the goal, its owner and current result. A retry should not create another copy of the goal.
- The process inspector shows individual runs and evidence. Opening an internal supervisor should not turn it into an editable worker conversation.
- The notification feed surfaces decisions and deliveries with a destination. Opening a notification must not decide the request. Follow the action and return to the same task.

## 3 · Studio and BotWorks experience

- In Studio, send the first message with the welcome scene open. The frame should survive until the explicit handoff. Reopen a report after switching to the browser and back.
- Mark a page and return to Live Stage. The next message must not include the hidden page URL or its annotations. Repeat with the browser visible to check the positive case.
- In BotWorks, switch between two local sessions. Check the actor, tab, current activity and output on each side. A local session should not take over Studio.
- Find an older message and inspect its context. Verify that an opted-in foreground sound corresponds to a new actionable event. Reopening history must stay quiet.

## Integration check

Build and test each head on its declared upstream base first. Then check the same journey on the combined preview, including restart, a changed artifact and a pending decision. Keep desktop launch profiles, private service configuration, skill installers, credentials and trading execution out of these changes.
