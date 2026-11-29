import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { cn } from "cn";

import { AlertDialogPortal, AlertDialogOverlay } from "../shadcn/alert-dialog";
import { ModalLayerProvider, useModalLayer, useModalLayerStyle } from "./portal-layer";

export function AlertDialogContent({
  className,
  children,
  container,
  size = "default",
  style,
  ...props
}: AlertDialogPrimitive.Popup.Props & {
  container?: AlertDialogPrimitive.Portal.Props["container"];
  size?: "default" | "sm";
}) {
  const layer = useModalLayer(style);
  const popupStyle = useModalLayerStyle(style, layer.modalZIndex);
  return (
    <AlertDialogPortal container={container}>
      <AlertDialogOverlay style={{ zIndex: layer.modalZIndex - 1 }} />
      <AlertDialogPrimitive.Popup
        data-slot="alert-dialog-content"
        data-size={size}
        className={cn(
          "group/alert-dialog-content fixed top-1/2 left-1/2 z-50 grid w-full -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none data-[size=default]:max-w-xs data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className,
        )}
        style={popupStyle}
        {...props}
      >
        <ModalLayerProvider layer={layer}>{children}</ModalLayerProvider>
      </AlertDialogPrimitive.Popup>
    </AlertDialogPortal>
  );
}

export * from "../shadcn/alert-dialog";
