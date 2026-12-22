import { ModGroup, ModMetadata, ModProfile, ModsConfig } from "../types";
import { DLC_PACKAGE_IDS, isCoreModId, isDlcModId, normalizeModId, normalizeModIdList } from "../utils/modId";

export type ExportFormat = "modsconfig" | "rimsort" | "rimpy" | "txt";

export interface ImportResolution {
  /** Eşleşen modların package_id'leri (dosya sırası korunur) */
  resolved: string[];
  /** Kütüphanede bulunamayan orijinal girdiler (kayıp/dead olarak işaretlenir) */
  missing: string[];
}

/** ModsConfig.xml içe aktarımında ayrıştırılan iki blok. */
export interface ParsedModsConfigXml {
  /** Yalnız gerçek modlar; DLC ve knownExpansions kimlikleri burada YOKTUR. */
  activeMods: string[];
  /** DLC / genişleme kimlikleri. */
  knownExpansions: string[];
  hasActiveModsBlock: boolean;
  hasKnownExpansionsBlock: boolean;
}

const XML_ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

const escapeXml = (s: string): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => XML_ESCAPE[c] || c);

const decodeXml = (s: string): string =>
  String(s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** Bir XML parçasındaki tüm `<li>...</li>` değerlerini çözer. */
function extractLiValues(xml: string): string[] {
  const out: string[] = [];
  const liRe = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = liRe.exec(xml))) {
    const value = decodeXml(match[1]).trim();
    if (value) out.push(value);
  }
  return out;
}

/**
 * ModsConfig.xml'i `activeMods` ve `knownExpansions` bloklarına AYIRIR.
 *
 * - DLC kimlikleri (`ludeon.royalty` vb.) hiçbir zaman `activeMods` içine
 *   konmaz; yalnız `knownExpansions` alanında yaşar.
 * - `<activeMods>` bloğu yoksa eski biçim desteği için `knownExpansions`
 *   bloğu çıkarıldıktan sonra kalan `<li>` değerleri kullanılır.
 */
export function parseModsConfigXml(content: string): ParsedModsConfigXml {
  const xml = content || "";
  const activeBlock = /<activeMods[^>]*>([\s\S]*?)<\/activeMods>/i.exec(xml);
  const expansionsBlock = /<knownExpansions[^>]*>([\s\S]*?)<\/knownExpansions>/i.exec(xml);

  const rawExpansions = expansionsBlock ? extractLiValues(expansionsBlock[1]) : [];

  let rawActive: string[];
  if (activeBlock) {
    rawActive = extractLiValues(activeBlock[1]);
  } else {
    const withoutExpansions = xml.replace(
      /<knownExpansions[^>]*>[\s\S]*?<\/knownExpansions>/gi,
      ""
    );
    rawActive = extractLiValues(withoutExpansions);
  }

  // DLC kimlikleri, XML'de knownExpansions boş olsa bile aktif listeye giremez.
  // Yalnız dosyada GERÇEKTEN görülen DLC kimlikleri knownExpansions'a taşınır;
  // sahip olunmayan DLC uydurulmaz.
  const activeDlcIds = rawActive.filter((id) => isDlcModId(id));
  // Çekirdek paket (ludeon.rimworld) DLC sayılmaz; aktif listede kalır.
  const expansions = normalizeModIdList(
    [...rawExpansions, ...activeDlcIds].filter((id) => !isCoreModId(id))
  );
  const expansionSet = new Set(expansions);
  const activeMods = normalizeModIdList(rawActive).filter((id) => !expansionSet.has(id));

  return {
    activeMods,
    knownExpansions: expansions,
    hasActiveModsBlock: activeBlock !== null,
    hasKnownExpansionsBlock: expansionsBlock !== null
  };
}

/**
 * Dosya içeriğini uzantıya ve içeriğe göre esnek şekilde mod girdisi listesine çevirir.
 * Desteklenenler:
 *  - RimSort (.rmod) / RimPy (.json): JSON dizi ya da nesne (loadOrder/activeMods/mods)
 *  - ModsConfig.xml: `<activeMods>` blokları (DLC'ler hariç)
 *  - Düz metin (.txt / .rws): her satır bir girdi
 */
export function parseModList(content: string, ext: string): string[] {
  const trimmed = (content || "").trim();
  if (!trimmed) return [];

  const isXml = /\.xml$/i.test(ext) || trimmed.startsWith("<?xml") || trimmed.includes("<ModsConfigData");
  const isJson = /\.json$/i.test(ext) || trimmed.startsWith("{") || trimmed.startsWith("[");

  // --- ModsConfig.xml / XML ---
  if (isXml) {
    return parseModsConfigXml(trimmed).activeMods;
  }

  // --- JSON (RimSort .rmod / RimPy) ---
  if (isJson) {
    try {
      return extractJsonEntries(JSON.parse(trimmed));
    } catch {
      // JSON değilse metin olarak devam et
    }
  }

  // --- Düz metin ---
  return trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("//"));
}

function extractJsonEntries(data: unknown): string[] {
  const out: string[] = [];
  if (Array.isArray(data)) {
    for (const item of data) {
      if (typeof item === "string") out.push(item);
      else if (item && typeof item === "object" && "packageId" in item) {
        out.push(String((item as { packageId: unknown }).packageId));
      }
    }
    return out;
  }
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    // RimSort .rmod — loadOrder[].packageId (enabled olanlar)
    if (Array.isArray(record.loadOrder)) {
      for (const it of record.loadOrder) {
        if (it && typeof it === "object") {
          const entry = it as { packageId?: unknown; enabled?: unknown };
          if (entry.packageId && entry.enabled !== false) {
            out.push(String(entry.packageId));
          }
        }
      }
    }
    // RimPy / RimSort — activeMods / mods
    for (const key of ["activeMods", "mods"]) {
      if (Array.isArray(record[key])) {
        for (const it of record[key] as unknown[]) {
          if (typeof it === "string") out.push(it);
          else if (it && typeof it === "object" && "packageId" in it) {
            out.push(String((it as { packageId: unknown }).packageId));
          }
        }
      }
    }
  }
  // .rmod aynı listeyi hem loadOrder hem activeMods olarak taşır.
  return [...new Set(out)];
}

/** Dosyada taşınan grup: kimlik ve açık/kapalı durumu alan tarafta üretilir. */
export interface ModListGroup {
  name: string;
  mods: string[];
}

export const packGroups = (groups: ModGroup[] | undefined): ModListGroup[] =>
  (groups ?? []).filter((g) => !g.isSystem && g.modIds.length > 0).map((g) => ({ name: g.name, mods: normalizeModIdList(g.modIds) }));

/** Dosyadan gelen grupları mevcutlara ekler; aynı adlı grup tekrar açılmaz. */
export function mergeGroups(current: ModGroup[], incoming: ModListGroup[]): ModGroup[] {
  const groups = current.map((g) => ({ ...g, modIds: [...g.modIds] }));
  const grouped = new Set(groups.flatMap((g) => normalizeModIdList(g.modIds)));
  for (const { name, mods } of incoming) {
    const ids = normalizeModIdList(mods).filter((id) => !grouped.has(id));
    if (ids.length === 0) continue;
    ids.forEach((id) => grouped.add(id));
    const same = groups.find((g) => g.name === name);
    if (same) same.modIds.push(...ids);
    else groups.push({ id: crypto.randomUUID(), name, modIds: ids, expanded: true });
  }
  return groups;
}

/** Yalnız .rmod grup taşır; ModsConfig, RimPy ve düz metinde grup alanı yoktur. */
export function parseModListGroups(content: string): ModListGroup[] {
  try {
    const groups: unknown = (JSON.parse(content) as { groups?: unknown } | null)?.groups;
    if (!Array.isArray(groups)) return [];
    return groups.filter((g): g is ModListGroup =>
      typeof g?.name === "string" && Array.isArray(g.mods) && g.mods.every((m: unknown) => typeof m === "string"));
  } catch {
    return [];
  }
}

/**
 * Import girdilerini kurulu mod kütüphanesine göre çözer.
 *  - Sayısal girdi → workshop klasör kimliği: dir_path segmenti veya url içinde eşleşir
 *  - Paket kimliği / mod adı / klasör adı → package_id
 *  - Eşleşemeyenler → missing
 */
export function resolveImportEntries(entries: string[], allMods: ModMetadata[]): ImportResolution {
  const resolved: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const candidates = (allMods || []).filter((m) => !m.isDead);

  for (const raw of entries) {
    let entry = String(raw ?? "").trim();
    if (!entry) continue;

    // RimPy tarzı "modAdi:steamid" veya "klasör:steamid" — sayısal parçayı ayır
    let steamId: string | null = null;
    if (/^\d{4,}$/.test(entry)) {
      steamId = entry;
      entry = "";
    } else if (entry.includes(":")) {
      const parts = entry.split(":");
      const tail = parts[parts.length - 1].trim();
      if (/^\d{4,}$/.test(tail)) {
        steamId = tail;
        entry = parts.slice(0, -1).join(":").trim();
      }
    }

    let match: ModMetadata | undefined;
    if (steamId) {
      const id = normalizeModId(steamId);
      match = candidates.find((m) => {
        const segs = (m.dir_path || "").split(/[\\/]/).map((s) => normalizeModId(s));
        return segs.includes(id) || normalizeModId(m.url || "").includes(`id=${steamId}`);
      });
    }

    const norm = normalizeModId(entry);
    if (!match && norm) {
      match =
        candidates.find((m) => normalizeModId(m.package_id) === norm) ||
        candidates.find((m) => normalizeModId(m.name) === norm) ||
        candidates.find((m) => {
          const base = (m.dir_path || "").split(/[\\/]/).filter(Boolean).pop() || "";
          return normalizeModId(base) === norm;
        });
    }

    if (match) {
      const pid = normalizeModId(match.package_id);
      if (!seen.has(pid)) {
        seen.add(pid);
        resolved.push(pid);
      }
    } else {
      missing.push(String(raw).trim());
    }
  }

  return { resolved, missing };
}

/**
 * Profili seçilen formata göre serileştirir.
 * ModsConfig.xml çıktısında `activeMods` ve `knownExpansions` AYRI bloklar
 * olarak üretilir; DLC kimlikleri aktif bloğa yazılmaz.
 */
export function buildExportContent(profile: ModProfile, format: ExportFormat, config?: ModsConfig): string {
  const active = profile.active_mods || [];

  switch (format) {
    case "modsconfig": {
      const activeIds = normalizeModIdList(active);
      const configuredExpansions = config?.known_expansions?.length
        ? config.known_expansions
        : [];
      // Profilde DLC varsa knownExpansions'a taşı, aktif bloktan çıkar.
      const activeDlcIds = activeIds.filter((id) => DLC_PACKAGE_IDS.includes(id));
      const expansions = normalizeModIdList(
        [...configuredExpansions, ...activeDlcIds].filter((id) => !isCoreModId(id))
      );
      const expansionSet = new Set(expansions);
      const normalActive = activeIds.filter((id) => !expansionSet.has(id));

      const modLines = normalActive.length
        ? normalActive.map((id) => `      <li>${escapeXml(id)}</li>`).join("\n")
        : "      <!-- aktif mod yok -->";
      const expLines = expansions.map((id) => `      <li>${escapeXml(id)}</li>`).join("\n");
      return [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<ModsConfigData>",
        `  <version>${escapeXml(config?.version || "1.5.4134")}</version>`,
        "  <activeMods>",
        modLines,
        "  </activeMods>",
        "  <knownExpansions>",
        expLines,
        "  </knownExpansions>",
        "</ModsConfigData>",
        "",
      ].join("\n");
    }

    case "rimsort": {
      const now = new Date();
      const date = now.toISOString().replace("T", " ").slice(0, 19);
      return JSON.stringify(
        {
          date,
          loadOrder: active.map((packageId) => ({ packageId: normalizeModId(packageId), enabled: true })),
          activeMods: normalizeModIdList(active),
          inactiveMods: [],
          customMods: [],
          name: profile.name,
          description: profile.description || "",
          groups: packGroups(profile.groups),
        },
        null,
        2
      );
    }

    case "rimpy":
      return JSON.stringify(normalizeModIdList(active), null, 2);

    case "txt":
    default:
      return [...normalizeModIdList(active), ""].join("\n");
  }
}

/** Seçilen formata göre kayıt diyaloğu için önerilen dosya adı */
export function suggestedFileName(profileName: string, format: ExportFormat): string {
  const safe = (profileName || "preset").replace(/[\\/:*?"<>|]/g, "_");
  switch (format) {
    case "modsconfig":
      return "ModsConfig.xml";
    case "rimsort":
      return `${safe}.rmod`;
    case "rimpy":
      return `${safe}_rimpy.json`;
    case "txt":
      return `${safe}.txt`;
  }
}

export function formatExtension(format: ExportFormat): string {
  switch (format) {
    case "modsconfig":
      return "xml";
    case "rimsort":
      return "rmod";
    case "rimpy":
      return "json";
    case "txt":
      return "txt";
  }
}
