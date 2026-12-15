import { desktopBridgeVersion, type DesktopBridge, type LocalEvent } from "@repo/runtime-local/bridge";
import { contextBridge, ipcRenderer, webUtils } from "electron";

const expected = process.argv.find((value) => value.startsWith("--desktop-origin="))?.slice("--desktop-origin=".length);
declare const location: { origin: string };
if (process.isMainFrame && expected && location.origin === decodeURIComponent(expected)) {
  const call = <T>(method: string, payload?: unknown): Promise<T> =>
    ipcRenderer.invoke("desktop:invoke", method, payload);
  const bridge: DesktopBridge = {
    version: desktopBridgeVersion,
    info: () => call("info"),
    login: () => call("login"),
    cancelLogin: () => call("cancelLogin"),
    logout: () => call("logout"),
    switchWorkspace: (workspaceId) => call("switchWorkspace", workspaceId),
    discardEmpty: (id) => call("discardEmpty", id),
    refreshSession: (rejectedToken) => call("refreshSession", rejectedToken),
    importLocalPlugin: () => call("importLocalPlugin"),
    listLocalPlugins: () => call("listLocalPlugins"),
    listSessions: (query = {}) => call("list", query),
    listProjects: () => call("projects"),
    selectWorkspace: () => call("selectWorkspace"),
    createSession: (workspace, providerId, reasoningEffort, authorizationMode, pluginActivations) =>
      call("create", {
        workspace,
        providerId,
        reasoningEffort,
        authorizationMode,
        pluginActivations,
      }),
    referenceFile: async (id, file) => {
      const path = webUtils.getPathForFile(file);
      if (path) {
        const relativePath = await call<string | null>("workspaceFilePath", { id, path });
        if (relativePath !== null) return relativePath;
      }
      if (file.size > 10 * 1024 * 1024) throw new Error("本地附件不能超过 10 MiB");
      return call<string>("importAttachment", {
        id,
        filename: file.name,
        bytes: new Uint8Array(await file.arrayBuffer()),
      });
    },
    openDelegatedTaskStream: (id, taskId, parentSessionId) =>
      call("openDelegatedTaskStream", { id, taskId, parentSessionId }),
    closeDelegatedTaskStream: (subscriptionId) => call("closeDelegatedTaskStream", subscriptionId),
    listFeedback: (id) => call("listFeedback", id),
    setFeedback: (id, target, rating) => call("setFeedback", { id, target, rating }),
    getSession: (id, cursor) => call("get", { id, cursor }),
    forkSession: (id, target) => call("forkSession", { id, target }),
    changeHistory: (id, expectedLeaf, action, clientCapabilities) =>
      call("changeHistory", { id, expectedLeaf, action, clientCapabilities }),
    callAppTool: (id, requestId, toolCallId, name, args) =>
      call("callAppTool", { id, requestId, toolCallId, name, args }),
    cancelAppCall: (id, requestId) => call("cancelAppCall", { id, requestId }),
    openStream: (id) => call("openStream", id),
    send: (id, parts, messageId, clientCapabilities) => call("send", { id, parts, messageId, clientCapabilities }),
    submitInteractionResponse: (id, command) => call("submitInteractionResponse", { id, command }),
    submitRunInput: (id, expectedTurnId, parts, messageId, mode) =>
      call("submitRunInput", { id, expectedTurnId, parts, messageId, mode }),
    setAuthorizationMode: (id, authorizationMode) => call("setAuthorizationMode", { id, authorizationMode }),
    setModelBinding: (id, providerId, reasoningEffort) => call("setModelBinding", { id, providerId, reasoningEffort }),
    stop: (id, expectedTurnId) => call("stop", { id, expectedTurnId }),
    removeSession: (id) => call("remove", id),
    listFiles: (id, path) => call("listFiles", { id, path }),
    readFile: (id, path) => call("readFile", { id, path }),
    writeFile: (id, path, content, expectedHash) => call("writeFile", { id, path, content, expectedHash }),
    subscribe: (listener) => {
      const handler = (_event: unknown, data: LocalEvent) => listener(data);
      ipcRenderer.on("desktop:event", handler);
      return () => ipcRenderer.removeListener("desktop:event", handler);
    },
  };
  contextBridge.exposeInMainWorld("desktop", Object.freeze(bridge));
}
