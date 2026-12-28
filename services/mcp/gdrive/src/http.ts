/** Injectable fetch shared by the auth chain and the Gmail client (tests stub it; no network). */
export type FetchLike = typeof fetch;

let fetchImpl: FetchLike = globalThis.fetch.bind(globalThis);

export function setFetchImpl(fn: FetchLike | null): void {
  fetchImpl = fn ?? globalThis.fetch.bind(globalThis);
}

export function getFetch(): FetchLike {
  return fetchImpl;
}
