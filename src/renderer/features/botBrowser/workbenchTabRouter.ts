import type { BotBrowserTabCommand, BotBrowserTabCommandResult } from './types';

export interface WorkbenchScope {
  sessionId: string;
  metabotId: number;
}

type Controller = (command: BotBrowserTabCommand) => Promise<BotBrowserTabCommandResult>;

const unavailable = 'The matching BotWorks session is not visible. Open its Bot Browser to continue.';

export function createWorkbenchRouter() {
  // There is one foreground conversation per desktop renderer. Never resolve
  // an outstanding command against a different mount, even for the same Bot.
  let current: { scope: WorkbenchScope; control: Controller } | null = null;
  function register(scope: WorkbenchScope, control: Controller) {
    const entry = { scope: { ...scope }, control };
    current = entry;
    return () => {
      if (current === entry) current = null;
    };
  }

  async function route(command: BotBrowserTabCommand & { workbench?: WorkbenchScope }) {
    const owner = current;
    const target = command.workbench;
    if (!owner || !target?.sessionId || !Number.isSafeInteger(target.metabotId) || target.metabotId < 1
        || target.sessionId !== owner.scope.sessionId || target.metabotId !== owner.scope.metabotId
        || (command.sessionId && command.sessionId !== target.sessionId) || command.role === 'stage') {
      throw new Error(unavailable);
    }
    const result = await owner.control(command);
    if (current !== owner) throw new Error(unavailable);
    return result;
  }

  return { register, route };
}

const router = createWorkbenchRouter();
export const registerWorkbench = router.register;
export const routeWorkbenchCommand = router.route;
