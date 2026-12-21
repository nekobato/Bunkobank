/** Keeps decrypted pages mounted only during a verified reading session.
 * @module
 */
import { ref, watch, type Ref } from "vue";
import type { LibraryResponse } from "@bunkobank/contracts";

type Access = "checking" | "open" | "locked" | "unavailable";

/** Lock notifications only revoke access. Only the server can grant it. */
const openLockChannel = (): BroadcastChannel | null => {
  try {
    return new BroadcastChannel("bunkobank-library-lock");
  } catch {
    // Private or embedded browsers may only support the server check.
    return null;
  }
};

/** Immediately invalidate readers in other windows on this origin. */
export const notifyLibraryLock = (id: string): void => {
  const channel = openLockChannel();
  channel?.postMessage(id);
  channel?.close();
};

/** Suspend hidden encrypted readers, including pages in the back/forward cache. */
export const useReaderAccess = (
  library: Readonly<Ref<LibraryResponse | null>>,
  getLibrary: (id: string) => Promise<LibraryResponse>
) => {
  const access = ref<Access>("checking");
  if (typeof document === "undefined") return access;

  watch(
    library,
    (current, _, cleanup) => {
      access.value = "checking";
      if (!current) return;
      if (current.kind === "directory") {
        access.value = "open";
        return;
      }

      const channel = openLockChannel();
      let revision = 0;
      let timer: number | undefined;

      /** Discard any in-flight response before the next validation. */
      const suspend = (): void => {
        ++revision;
        window.clearTimeout(timer);
        access.value = "checking";
      };

      /** Recheck while visible to include locks from another browser or device. */
      const check = async (): Promise<void> => {
        const request = ++revision;
        try {
          const result = await getLibrary(current.id);
          if (request !== revision) return;
          access.value =
            result.id === current.id && result.lockState === "unlocked"
              ? "open"
              : "locked";
        } catch {
          if (request !== revision) return;
          access.value = "unavailable";
        }
        timer = window.setTimeout(check, 2000);
      };

      /** Never reuse the previous page on return from the background. */
      const resume = (): void => {
        suspend();
        if (!document.hidden) void check();
      };

      if (channel) {
        channel.onmessage = ({ data }) => {
          if (data !== current.id) return;
          suspend();
          access.value = "locked";
          if (!document.hidden) timer = window.setTimeout(check, 2000);
        };
      }

      document.addEventListener("visibilitychange", resume);
      window.addEventListener("pagehide", suspend);
      window.addEventListener("pageshow", resume);
      cleanup(() => {
        suspend();
        channel?.close();
        document.removeEventListener("visibilitychange", resume);
        window.removeEventListener("pagehide", suspend);
        window.removeEventListener("pageshow", resume);
      });
      resume();
    },
    { immediate: true, flush: "sync" }
  );

  return access;
};
