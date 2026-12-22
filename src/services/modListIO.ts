import { ModGroup, ModMetadata, ModProfile, ModsConfig } from "../types";
import { isCoreModId, isDlcModId, normalizeModId, normalizeModIdList } from "../utils/modId";

/** `rimui` kendi biçimimizdir. `rml` oyunun mod menüsünün listesidir; RimSort ve RimPy de onu ve ModsConfig.xml'i okur. */
export type ExportFormat = "rimui" | "rml" | "modsconfig" | "txt";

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

  const isXml = /\.xml$/i.test(ext) || trimmed.startsWith("<?xml") || /^<(ModsConfigData|savedModList|savegame)/.test(trimmed);
  const isJson = /\.json$/i.test(ext) || trimmed.startsWith("{") || trimmed.startsWith("[");

  // --- ModsConfig.xml / XML ---
  if (isXml) {
    // .rml listesi ve .rws kaydı: aynı dosyada mod adları ve Steam numaraları da <li> içindedir.
    const saved = /<modIds[^>]*>([\s\S]*?)<\/modIds>/i.exec(trimmed) ?? /<ids[^>]*>([\s\S]*?)<\/ids>/i.exec(trimmed);
    if (saved) return extractLiValues(saved[1]);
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

/** `order`: oyunun kendisi dahil yazılacak sıra. DLC'ler ModsConfig'te ayrıca knownExpansions'ta yer alır. */
export function buildExportContent(
  profile: ModProfile,
  order: string[],
  format: Exclude<ExportFormat, "rimui">,
  find: (id: string) => ModMetadata | undefined,
  config?: ModsConfig
): string {
  const version = config?.version || "1.6";
  const list = (tag: string, values: string[], indent: string) =>
    [`${indent}<${tag}>`, ...values.map((v) => `${indent}  <li>${escapeXml(v)}</li>`), `${indent}</${tag}>`].join("\n");
  const nameOf = (id: string) => (isCoreModId(id) ? "Core" : find(id)?.name || id);

  switch (format) {
    case "rml":
      return [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<savedModList>",
        "  <meta>",
        `    <gameVersion>${escapeXml(version)}</gameVersion>`,
        list("modIds", order, "    "),
        list("modSteamIds", order.map((id) => find(id)?.workshop_id || "0"), "    "),
        list("modNames", order.map(nameOf), "    "),
        "  </meta>",
        "  <modList>",
        list("ids", order, "    "),
        list("names", order.map(nameOf), "    "),
        "  </modList>",
        "</savedModList>",
        ""
      ].join("\n");
    case "modsconfig":
      return [
        '<?xml version="1.0" encoding="utf-8"?>',
        "<ModsConfigData>",
        `  <version>${escapeXml(version)}</version>`,
        list("activeMods", order, "  "),
        list("knownExpansions", normalizeModIdList([...(config?.known_expansions ?? []), ...order.filter(isDlcModId)]), "  "),
        "</ModsConfigData>",
        ""
      ].join("\n");
    case "txt":
      return [`# ${profile.name}`, ...order, ""].join("\n");
  }
}
