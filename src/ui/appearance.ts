/** Tema ve yazı tipi: kök öğeye yazılır, renkler `themes.css` içindedir. */
export const THEMES = ["blue", "graphite", "forest", "paper", "ice"] as const;
export const FONTS = ["inter", "system", "mono", "candara", "marker", "comic"] as const;

const pick = (list: readonly string[], value: string | undefined): string =>
  value && list.includes(value) ? value : list[0];

export function applyAppearance(settings: { theme?: string; font?: string }): void {
  const root = document.documentElement.dataset;
  root.theme = pick(THEMES, settings.theme);
  root.font = pick(FONTS, settings.font);
}
