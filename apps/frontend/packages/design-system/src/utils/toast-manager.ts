import { Toast } from "@base-ui/react/toast";

// Platform mounts the only Toaster. Federation shares this emitter with remotes.
export const toast = Toast.createToastManager();
