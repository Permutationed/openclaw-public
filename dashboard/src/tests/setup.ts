import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach } from "bun:test";

// Preserve Bun's native fetch primitives. happy-dom's Request/Headers/Response
// resolve URLs relative to window.location and break tests that construct
// Requests against explicit hosts (e.g. route-auth.test.ts).
const NativeRequest = globalThis.Request;
const NativeHeaders = globalThis.Headers;
const NativeResponse = globalThis.Response;

GlobalRegistrator.register();

globalThis.Request = NativeRequest as typeof Request;
globalThis.Headers = NativeHeaders as typeof Headers;
globalThis.Response = NativeResponse as typeof Response;

// happy-dom shares one document across all tests. testing-library's
// `cleanup()` clears the global document and breaks downstream tests, so we
// only wipe the body / html dataset between tests instead.
afterEach(() => {
  if (typeof document !== "undefined" && document.body) {
    document.body.innerHTML = "";
  }
});
