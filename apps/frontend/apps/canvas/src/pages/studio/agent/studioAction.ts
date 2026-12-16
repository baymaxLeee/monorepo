import { getErrorMessage } from "@repo/shared";

export const idleAction = { pending: false, error: undefined as string | undefined };

type ActionStore = {
  get(): typeof idleAction;
  set(state: typeof idleAction): void;
};

// The page agent observes primitive state, not the promise returned by a custom API.
// Keep pending set through the command queue and the matching canvas projection.
export function studioAction<Args extends unknown[], Result>(store: ActionStore, run: (...args: Args) => Result) {
  return (...args: Args) => {
    if (store.get().pending) throw new Error("上一项操作尚未完成");
    const result = run(...args);
    if (!(result instanceof Promise)) {
      store.set(idleAction);
      return result;
    }
    store.set({ pending: true, error: undefined });
    void result.then(
      () => store.set(idleAction),
      (error) => store.set({ pending: false, error: getErrorMessage(error, "页面操作失败") }),
    );
    return undefined;
  };
}
