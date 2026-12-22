import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";

const LATEST_API = "https://api.github.com/repos/Pulsariums/RimUi/releases/latest";
const RELEASES_PAGE = "https://github.com/Pulsariums/RimUi/releases/latest";

export interface AvailableUpdate {
  version: string;
  /** Sürüm notundaki maddeler (İngilizce). */
  notes: string[];
}

export function isNewer(candidate: string, current: string): boolean {
  const a = candidate.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

export async function findUpdate(): Promise<AvailableUpdate | null> {
  const res = await fetch(LATEST_API, { headers: { Accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
  const { tag_name, body } = (await res.json()) as { tag_name: string; body?: string };
  const version = tag_name.replace(/^v/, "");
  return isNewer(version, await getVersion()) ? { version, notes: [...(body ?? "").matchAll(/^- (.+)$/gm)].map(m => m[1].replace(/[*`]/g, "")) } : null;
}

/**
 * Yeni sürümü indirir, doğrular ve yerine koyar; çağıran uygulamayı yeniden başlatır.
 * Kendini değiştiremeyen kurulumda (ör. .deb) indirme sayfasını açar.
 */
export async function installUpdate(version: string): Promise<"installed" | "page"> {
  try {
    await invoke("install_update", { version });
    return "installed";
  } catch (err) {
    if (err !== "unsupported") throw err;
    await openUrl(RELEASES_PAGE);
    return "page";
  }
}
