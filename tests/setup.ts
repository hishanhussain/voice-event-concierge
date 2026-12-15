/**
 * No network in tests (CLAUDE.md). Any fetch that a test did not stub with
 * vi.stubGlobal fails loudly. Plain assignment (not vi.stubGlobal) so that
 * vi.unstubAllGlobals() puts this guard back, not the real fetch.
 */
globalThis.fetch = (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return Promise.reject(new Error(`Network is disabled in tests (fetch ${url})`));
};
