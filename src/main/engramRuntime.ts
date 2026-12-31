import type { EngramStore } from './engramStore';
import type { EngramPinPublisher } from './services/engramPinPublisher';

/**
 * Runtime singleton accessors for EngramStore and EngramPinPublisher.
 *
 * Leaf module mirroring chainContentHistoryRuntime.ts so coworkRunner,
 * dreamService, chainWriteLedger, and main.ts share the active Engram runtime
 * without creating circular imports. Null simply means disabled (unit tests
 * or early boot).
 */
let engramStore: EngramStore | null = null;
let engramPublisher: EngramPinPublisher | null = null;

export function setEngramStore(store: EngramStore | null): void {
  engramStore = store;
}

export function getEngramStore(): EngramStore | null {
  return engramStore;
}

export function setEngramPublisher(publisher: EngramPinPublisher | null): void {
  engramPublisher = publisher;
}

export function getEngramPublisher(): EngramPinPublisher | null {
  return engramPublisher;
}
