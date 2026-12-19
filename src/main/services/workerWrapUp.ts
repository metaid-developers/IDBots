// Services are created per request. Share the live signal only for the
// lifetime of an attempt, never infer wrap-up from its age.
const wrapping = new Set<string>();

export const markWorkerWrapUp = (id: string) => { wrapping.add(id); };
export const clearWorkerWrapUp = (id: string) => { wrapping.delete(id); };
export const isWorkerWrappingUp = (id: string) => wrapping.has(id);
