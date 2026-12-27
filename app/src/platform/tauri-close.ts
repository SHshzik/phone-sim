import { getCurrentWindow } from "@tauri-apps/api/window";

export function installCloseHandler(requestClose: (destroy: () => Promise<void>) => void) {
  const window = getCurrentWindow();
  return window.onCloseRequested((event) => {
    event.preventDefault();
    requestClose(() => window.destroy());
  });
}
