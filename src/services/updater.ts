import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

const LATEST_API = "https://api.github.com/repos/Pulsariums/RimUi/releases/latest";
const RELEASES_PAGE = "https://github.com/Pulsariums/RimUi/releases/latest";

export interface AvailableUpdate {
  version: string;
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

/** Sürüm denetimi GitHub API'sinden yapılır; imzalı latest.json gerektirmez. */
export async function findUpdate(): Promise<AvailableUpdate | null> {
  const res = await fetch(LATEST_API, { headers: { Accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
  const { tag_name } = (await res.json()) as { tag_name: string };
  const version = tag_name.replace(/^v/, "");
  return isNewer(version, await getVersion()) ? { version } : null;
}

/** İmzalı paket varsa uygulama içinde kurar; yoksa indirme sayfasını açar. */
export async function installUpdate(): Promise<"installed" | "page"> {
  const signed = await check().catch(() => null);
  if (!signed) {
    await openUrl(RELEASES_PAGE);
    return "page";
  }
  await signed.downloadAndInstall();
  await relaunch();
  return "installed";
}
