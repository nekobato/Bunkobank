/** Reader lock and navigation regression tests.
 * @module
 */
import { effectScope, ref } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import type { LibraryResponse } from "@bunkobank/contracts";
import {
  useReaderAccess,
  notifyLibraryLock
} from "../app/composables/useReaderAccess";

const library: LibraryResponse = {
  id: "private",
  kind: "encrypted",
  lockState: "unlocked",
  name: "Books",
  rootPath: "/books",
  createdAt: "",
  updatedAt: ""
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("removes pages on lock and ignores a stale unlocked response, including on history restore", async () => {
  vi.useFakeTimers();
  const target = new EventTarget();
  vi.stubGlobal("document", target);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { setTimeout, clearTimeout })
  );
  const messages = new EventTarget();
  vi.stubGlobal(
    "BroadcastChannel",
    vi.fn(function () {
      return {
        set onmessage(listener: EventListener) {
          messages.addEventListener("message", listener);
        },
        postMessage(data: string) {
          messages.dispatchEvent(new MessageEvent("message", { data }));
        },
        close: vi.fn()
      };
    })
  );
  const scope = effectScope();
  const pending = Promise.withResolvers<LibraryResponse>();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(library)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ ...library, lockState: "locked" })
    .mockRejectedValueOnce(new Error("offline"));
  const access = scope.run(() => useReaderAccess(ref(library), fetch))!;
  expect(access.value).toBe("checking");
  await vi.advanceTimersByTimeAsync(2000);
  expect(access.value).toBe("open");
  notifyLibraryLock("other");
  expect(access.value).toBe("open");
  notifyLibraryLock(library.id);
  expect(access.value).toBe("locked");
  pending.resolve(library);
  await pending.promise;
  expect(access.value).toBe("locked");
  window.dispatchEvent(new Event("pagehide"));
  expect(access.value).toBe("checking");
  window.dispatchEvent(new Event("pageshow"));
  await vi.advanceTimersByTimeAsync(0);
  expect(access.value).toBe("locked");
  await vi.advanceTimersByTimeAsync(2000);
  expect(access.value).toBe("unavailable");
  scope.stop();
  expect(vi.getTimerCount()).toBe(0);
});
