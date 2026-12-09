import { Toast, ToastDescription, ToastRegion, ToastTitle, toast } from '@ui-sdk/react/toast';

// Toasts stack in the bottom-right corner; type colours the title only, the surface stays neutral.
function Toaster() {
  return (
    <ToastRegion side="bottom" align="end" aria-label="通知" className="z-[60]">
      {() => (
        <Toast className="wl-popup flex w-[min(360px,calc(100vw-32px))] flex-col gap-0.5 rounded-lg bg-surface-raised px-4 py-3 text-foreground shadow-md data-[type=error]:[&_[data-slot=toast-title]]:text-danger data-[type=success]:[&_[data-slot=toast-title]]:text-success">
          <ToastTitle className="text-[13px] font-medium" />
          <ToastDescription className="text-[13px] text-muted-foreground" />
        </Toast>
      )}
    </ToastRegion>
  );
}

export { Toaster, toast };
