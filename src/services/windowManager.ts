import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

type WindowLabel = "settings" | "steamcmd";

class WindowManager {
  private windows: Map<WindowLabel, WebviewWindow | null> = new Map();

  private configs: Record<WindowLabel, { url: string; width: number; height: number; title: string }> = {
    settings: {
      url: "/settings.html",
      width: 700,
      height: 550,
      title: "RimUI - Ayarlar",
    },
    steamcmd: {
      url: "/steamcmd.html",
      width: 1100,
      height: 760,
      title: "RimUI - SteamCMD",
    },
  };

  async open(label: WindowLabel): Promise<void> {
    let existing = this.windows.get(label) ?? null;
    if (!existing) {
      try {
        existing = await WebviewWindow.getByLabel(label);
      } catch {
        existing = null;
      }
      if (existing) this.windows.set(label, existing);
    }

    if (existing) {
      try {
        await existing.unminimize().catch(() => {});
        await existing.show().catch(() => {});
        await existing.setFocus();
        return;
      } catch {
        this.windows.set(label, null);
      }
    }

    const cfg = this.configs[label];
    try {
      const webview = new WebviewWindow(label, {
        url: cfg.url,
        title: cfg.title,
        width: cfg.width,
        height: cfg.height,
        minWidth: Math.round(cfg.width * 0.6),
        minHeight: Math.round(cfg.height * 0.6),
        resizable: true,
        decorations: false,
      });

      webview.once("tauri://created", () => {
        this.windows.set(label, webview);
        void webview.setFocus().catch(() => {});
      });

      webview.once("tauri://error", (e) => {
        console.error(`Pencere hatasi (${label}):`, e);
        this.windows.set(label, null);
      });
    } catch (e) {
      console.error(`Pencere olusturulamadi (${label}):`, e);
    }
  }
}

export const windowManager = new WindowManager();
