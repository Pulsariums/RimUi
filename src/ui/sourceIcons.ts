import { convertFileSrc } from "@tauri-apps/api/core";
import type { ModMetadata } from "../types";
import { normalizeModId } from "../utils/modId";

type Source = "workshop" | "local" | "external" | "scenario" | "dlc" | "dead";

const svg = (body: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

/** Kaynak ikonları tek renktir; rengi raf verir (kütüphane gri, aktif vurgu rengi). */
const SOURCE: Record<Source, string> = {
  workshop: svg('<path d="M12 15V4m0 11-4-4m4 4 4-4"/><path d="M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>'),
  local: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  external: svg('<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>'),
  scenario: svg('<path d="M6 3h9a3 3 0 0 1 3 3v12a3 3 0 0 0 3 3H9a3 3 0 0 1-3-3z"/><path d="M6 7H3V6a3 3 0 0 1 3-3M10 8h4M10 12h4"/>'),
  dead: svg('<path d="M5 5l14 14M19 5 5 19"/>'),
  dlc: svg('<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>')
};

/** DLC'ler: her birinin konusunu anlatan kendi çizimimiz ve rengi. */
const OFFICIAL: Record<string, [color: string, body: string]> = {
  royalty: ["#d9a92f", '<path d="M4 17h16l1-10-5 4-4-7-4 7-5-4z"/><path d="M4.5 20.5h15"/>'],
  ideology: ["#d65f4a", '<path d="M12 3c1 4 5 5.5 5 10a5 5 0 0 1-10 0c0-2.5 1.5-3.5 2-5.5 1.5 1 2 2 2.5 3.5.5-2.5.5-5 .5-8z"/><path d="M6 21h12"/>'],
  biotech: ["#3fa8c9", '<path d="M7 3c0 6 10 6 10 12v6M17 3c0 6-10 6-10 12v6"/><path d="M8 6h8M8 18h8M10 12h4"/>'],
  anomaly: ["#9a68c9", '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><path d="M12 8.5v7"/>'],
  odyssey: ["#4f8fe0", '<path d="M12 3c3.5 3 4.5 7 3.5 12h-7C7.5 10 8.5 6 12 3z"/><path d="M8.5 11 5 15v3l3.5-1.5M15.5 11 19 15v3l-3.5-1.5M12 18v3"/>']
};

/** İkonu kaba yazar; aynı ikon yeniden yazılmaz. */
export function setSourceIcon(host: HTMLElement, mod: ModMetadata, source: Source, title: string): void {
  const id = normalizeModId(mod.package_id);
  const own = source === "dlc" ? OFFICIAL[id.split(".").pop() ?? ""] : undefined;
  const signature = `${own ? id : source}|${mod.dir_path}`;
  host.title = title;
  if (host.dataset.icon === signature) return;
  host.dataset.icon = signature;
  host.classList.toggle("is-official", !!own);
  host.style.color = own ? own[0] : "";
  host.innerHTML = own ? svg(own[1]) : SOURCE[source];
  if (!own || !mod.dir_path) return;
  // Oyun kendi ikonunu taşıyorsa o gösterilir.
  const image = new Image();
  image.alt = "";
  image.onload = () => {
    if (host.dataset.icon === signature) host.replaceChildren(image);
  };
  image.src = convertFileSrc(`${mod.dir_path}/About/ModIcon.png`);
}

export const STAR_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z"/></svg>';

export function favoriteStar(): HTMLSpanElement {
  const star = document.createElement("span");
  star.className = "mod-favorite-star";
  star.innerHTML = STAR_SVG;
  return star;
}

export const LINK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>';

export const UPDATE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6"/></svg>';

export const FLAG_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4M5 5c5-3 8 3 14 0v9c-6 3-9-3-14 0"/></svg>';

export const ERROR_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 8v5M12 16.5v.01"/></svg>';
