import { invoke } from "@tauri-apps/api/core";
import { ModProfile, ProfileLibraryFile } from "../types";
import { normalizeModId, normalizeModIdList } from "../utils/modId";

/**
 * Profil kalıcılığı.
 *
 * Profil kütüphanesi `profiles.json` içinde tek bir zarf olarak tutulur; bu
 * dosya kanonik kaynaktır, localStorage yalnızca açılış önbelleğidir.
 */
export class ProfileService {
  /** Bir profilin kimlik taşıyan bütün alanlarını normalize eder. */
  private static normalizeProfile(profile: ModProfile): ModProfile {
    return {
      ...profile,
      active_mods: normalizeModIdList(profile.active_mods || []),
      dead_mods: (profile.dead_mods || []).map(normalizeModId),
      library_order: profile.library_order
        ? normalizeModIdList(profile.library_order)
        : undefined,
      groups: (profile.groups || []).map((group) => ({
        ...group,
        modIds: normalizeModIdList(group.modIds || [])
      }))
    };
  }

  /** Tauri hatasını okunabilir metne çevirir. */
  private static errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && "message" in error) {
      return String((error as { message?: unknown }).message ?? error);
    }
    return String(error);
  }

  /** Dosya bulunamadı hatası mı? (ilk açılışta normal karşılanır) */
  private static isNotFound(error: unknown): boolean {
    return /Dosya okunamadı|No such file|os error 2/i.test(
      ProfileService.errorMessage(error)
    );
  }

  /**
   * Profil kütüphanesi dosyasını okur.
   * Dosya yoksa `null` döner; parse/erişim hatası fırlatır (sessiz sıfırlama yok).
   */
  static async loadProfileLibrary(path: string): Promise<ProfileLibraryFile | null> {
    let raw: string;
    try {
      raw = await invoke<string>("read_text_file", { path });
    } catch (error) {
      if (ProfileService.isNotFound(error)) return null;
      throw new Error(`Profil dosyası okunamadı: ${ProfileService.errorMessage(error)}`);
    }

    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as ProfileLibraryFile).profiles)) {
        return parsed as ProfileLibraryFile;
      }
      // Eski tek-profil dosyası: çağıran taraf göç ettirir.
      return parsed as unknown as ProfileLibraryFile;
    } catch (error) {
      throw new Error(`Profil JSON çözümlenemedi: ${ProfileService.errorMessage(error)}`);
    }
  }

  /**
   * Profil kütüphanesini JSON olarak yazar.
   * Rust tarafı dizini oluşturur ve dosyayı tek hamlede değiştirir.
   */
  static async saveProfileLibrary(path: string, library: ProfileLibraryFile): Promise<void> {
    const content = JSON.stringify(
      {
        ...library,
        profiles: library.profiles.map((p) => ProfileService.normalizeProfile(p))
      }
    );

    try {
      await invoke<void>("write_text_file", { path, content });
    } catch (error) {
      throw new Error(`Profil dosyası yazılamadı: ${ProfileService.errorMessage(error)}`);
    }
  }
}
