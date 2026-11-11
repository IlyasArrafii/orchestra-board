// Read by Prism's core as it loads (imported before it): the view tokenizes on its own, so Prism must never
// highlight the page by itself when the document is ready.
const scope = globalThis as unknown as { Prism?: { manual?: boolean; disableWorkerMessageHandler?: boolean } }
scope.Prism = { ...scope.Prism, manual: true, disableWorkerMessageHandler: true }

export {}
