import { useDeferredValue, useSyncExternalStore } from "react";
import { Toaster as Sonner } from "sonner";
import { themeStore } from "@/lib/theme";

type ToasterProps = React.ComponentProps<typeof Sonner>;

const Toaster = ({ ...props }: ToasterProps) => {
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
    themeStore.getServerSnapshot,
  );
  const deferredTheme = useDeferredValue(theme);

  return (
    <Sonner
      theme={deferredTheme}
      className="toaster group"
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:rounded-xl group-[.toaster]:bg-popover group-[.toaster]:backdrop-blur-xl group-[.toaster]:text-popover-foreground group-[.toaster]:border-border-hover group-[.toaster]:shadow-(--shadow-popover)",
          description: "group-[.toast]:text-muted-foreground",
          actionButton:
            "group-[.toast]:rounded-lg group-[.toast]:bg-primary-fill group-[.toast]:font-semibold group-[.toast]:text-primary-fill-foreground",
          cancelButton:
            "group-[.toast]:rounded-lg group-[.toast]:bg-surface-2 group-[.toast]:text-muted-foreground",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
