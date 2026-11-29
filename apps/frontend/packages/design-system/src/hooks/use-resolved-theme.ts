import { useSyncExternalStore } from "react";

function subscribe(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

function readTheme(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

/** For integrations with an imperative theme API. CSS consumers inherit tokens directly. */
export function useResolvedTheme() {
  return useSyncExternalStore(subscribe, readTheme);
}
