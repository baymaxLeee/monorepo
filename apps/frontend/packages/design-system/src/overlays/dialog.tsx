import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Button } from "@repo/design-system/shadcn/button";
import { cn } from "cn";
import { XIcon } from "lucide-react";

import { DialogPortal, DialogOverlay } from "../shadcn/dialog";
import { ModalLayerProvider, useModalLayer, useModalLayerStyle } from "./portal-layer";

export function DialogContent({
  className,
  children,
  container,
  showCloseButton = true,
  style,
  ...props
}: DialogPrimitive.Popup.Props & {
  container?: DialogPrimitive.Portal.Props["container"];
  showCloseButton?: boolean;
}) {
  const layer = useModalLayer(style);
  const popupStyle = useModalLayerStyle(style, layer.modalZIndex);
  return (
    <DialogPortal container={container}>
      <DialogOverlay style={{ zIndex: layer.modalZIndex - 1 }} />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className,
        )}
        style={popupStyle}
        {...props}
      >
        <ModalLayerProvider layer={layer}>
          {children}
          {showCloseButton && (
            <DialogPrimitive.Close
              data-slot="dialog-close"
              render={<Button variant="ghost" className="absolute top-2 right-2" size="icon-sm" />}
            >
              <XIcon />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          )}
        </ModalLayerProvider>
      </DialogPrimitive.Popup>
    </DialogPortal>
  );
}

export * from "../shadcn/dialog";
