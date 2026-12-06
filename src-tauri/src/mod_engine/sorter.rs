use crate::mod_engine::xml_parser::ModMetadata;
use crate::mod_engine::dependency::sort_dependencies;
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CommunityRules {
    /// Mapping of packageId -> ideal index or load order category
    pub rules: HashMap<String, i32>,
}

/// Ultimate Sorter that applies community-based rules,
/// categories, and alphabetical rules as fallbacks.
/// Finally passes to `sort_dependencies` for micro-ordering of dependencies.
pub fn ultimate_sort(
    mut mods: Vec<ModMetadata>,
    community_rules: Option<&CommunityRules>,
) -> Result<Vec<ModMetadata>, String> {
    // 1. Initial rough sort based on core / standard loading categories or community rules
    // Standard RimWorld load order conventions:
    // Core (ludeon.rimworld) always first.
    // Royalty (ludeon.rimworld.royalty) second.
    // Ideology (ludeon.rimworld.ideology) third.
    // Biotech (ludeon.rimworld.biotech) fourth.
    // Anomaly (ludeon.rimworld.anomaly) fifth.
    // HugsLib next if present.
    // Rest of the mods sorted alphabetically as fallback or by community rules index.

    let get_mod_weight = |pkg_id: &str| -> i32 {
        match pkg_id {
            "ludeon.rimworld" => -100,
            "ludeon.rimworld.royalty" => -90,
            "ludeon.rimworld.ideology" => -80,
            "ludeon.rimworld.biotech" => -70,
            "ludeon.rimworld.anomaly" => -60,
            "unlimitedhugs.hugslib" => -50,
            other => {
                if let Some(rules) = community_rules {
                    if let Some(&weight) = rules.rules.get(other) {
                        return weight;
                    }
                }
                0 // Default weight
            }
        }
    };

    mods.sort_by(|a, b| {
        let weight_a = get_mod_weight(&a.package_id.to_lowercase());
        let weight_b = get_mod_weight(&b.package_id.to_lowercase());

        if weight_a != weight_b {
            weight_a.cmp(&weight_b)
        } else {
            // Alphabetical fallback
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        }
    });

    // 2. Perform DAG topological sort for precise dependency/before/after rules
    sort_dependencies(&mods)
}

/// RimSort hardcoded Tier 0 modları (RimWorld Core + DLC'ler + Harmony)
pub const TIER_ZERO_MODS: [&str; 8] = [
    "ludeon.rimworld",
    "ludeon.rimworld.royalty",
    "ludeon.rimworld.ideology",
    "ludeon.rimworld.biotech",
    "ludeon.rimworld.anomaly",
    "ludeon.rimworld.odyssey",
    "brrainz.harmony",
    "zetrith.prepatcher",
];

/// RimSort hardcoded Tier 1 modları (Framework'ler)
pub const TIER_ONE_MODS: [&str; 6] = [
    "unlimitedhugs.hugslib",
    "smashphil.vehicleframework",
    "adaptive.storage.framework",
    "aoba.framework",
    "ebsg.framework",
    "imranfish.xmlextensions",
];

/// Kahn's Algorithm ile topolojik sıralama
/// Başarılı olursa Ok(sorted), döngü varsa Err((from, to) pair'leri)
///
/// `order_index` düğümlerin istenen önceliğidir (aktif sıradaki indeks).
/// Sıfır dereceli düğümler `BinaryHeap` üzerinden önce indeks, sonra kimlik
/// sırasıyla çekilir; böylece aynı girdi her zaman aynı çıktıyı verir.
pub fn topological_sort(
    graph: &HashMap<String, Vec<String>>,
    order_index: &HashMap<String, usize>,
) -> Result<Vec<String>, Vec<(String, String)>> {
    let mut in_degree: HashMap<String, usize> = HashMap::new();
    let mut adjacency: HashMap<String, Vec<String>> = HashMap::new();

    // Tüm node'ları topla ve in_degree hesapla
    for (node, deps) in graph {
        in_degree.entry(node.clone()).or_insert(0);
        adjacency.entry(node.clone()).or_default();
        for dep in deps {
            in_degree.entry(dep.clone()).or_insert(0);
            adjacency.entry(dep.clone()).or_default().push(node.clone());
            *in_degree.entry(node.clone()).or_insert(0) += 1;
        }
    }

    // in_degree=0 olanları öncelik kuyruğuna ekle
    let mut queue: BinaryHeap<Reverse<(usize, String)>> = BinaryHeap::new();
    for (node, deg) in &in_degree {
        if *deg == 0 {
            let prio = order_index.get(node).copied().unwrap_or(usize::MAX);
            queue.push(Reverse((prio, node.clone())));
        }
    }

    // Kahn's Algorithm
    let mut sorted = Vec::new();
    while let Some(Reverse((_, node))) = queue.pop() {
        sorted.push(node.clone());
        if let Some(neighbors) = adjacency.get(&node) {
            for neighbor in neighbors {
                if let Some(deg) = in_degree.get_mut(neighbor) {
                    *deg -= 1;
                    if *deg == 0 {
                        let prio = order_index.get(neighbor).copied().unwrap_or(usize::MAX);
                        queue.push(Reverse((prio, neighbor.clone())));
                    }
                }
            }
        }
    }

    // Cycle kontrolü
    if sorted.len() != in_degree.len() {
        let mut cycles = Vec::new();
        for (node, deg) in &in_degree {
            if *deg > 0 {
                if let Some(deps) = graph.get(node) {
                    for dep in deps {
                        if in_degree.get(dep).copied().unwrap_or(0) > 0 {
                            cycles.push((dep.clone(), node.clone()));
                        }
                    }
                }
            }
        }
        // HashMap dolaşımı sırası değişebilir; hata çıktısı da deterministik olsun.
        cycles.sort();
        cycles.dedup();
        return Err(cycles);
    }

    Ok(sorted)
}

// ===== YARDIMCI FONKSİYONLAR =====

/// Grafı sadece aktif modlara göre filtrele
fn filter_graph_to_active(
    graph: &HashMap<String, Vec<String>>,
    active_ids: &HashSet<String>,
) -> HashMap<String, Vec<String>> {
    graph
        .iter()
        .filter(|(k, _)| active_ids.contains(*k))
        .map(|(k, v)| {
            (
                k.clone(),
                v.iter().filter(|d| active_ids.contains(*d)).cloned().collect(),
            )
        })
        .collect()
}

/// Bilinen tier modlarını topla.
/// Yalnız kendi listesindeki kimlikleri döndürür; bağımlılıkları genişletmez.
fn collect_tier_mods(known: &[&str], active: &HashSet<String>) -> HashSet<String> {
    known
        .iter()
        .filter(|known_id| active.contains(**known_id))
        .map(|known_id| known_id.to_string())
        .collect()
}

/// Tier 3 modları: Hiçbir modun bağımlılık listesinde olmayan (leaf) modlar
fn collect_tier_three_mods(
    active: &HashSet<String>,
    rev_deps: &HashMap<String, Vec<String>>,
) -> HashSet<String> {
    active
        .iter()
        .filter(|id| {
            // Hiçbir mod bu moda bağımlı değilse → Tier 3
            !rev_deps.contains_key(*id) || rev_deps[*id].is_empty()
        })
        .cloned()
        .collect()
}

/// Bir tier seti için alt-graf çıkar.
/// Tier'daki her kimlik graf düğümü olarak garanti edilir; aksi halde bağımlılığı
/// olmayan bir mod topolojik sıralamada hiç görünmez ve sonuç kümesi eksik kalır.
fn extract_tier_subgraph(
    full: &HashMap<String, Vec<String>>,
    tier: &HashSet<String>,
) -> HashMap<String, Vec<String>> {
    tier.iter()
        .map(|id| {
            let deps = full
                .get(id)
                .map(|deps| {
                    deps.iter()
                        .filter(|dep| tier.contains(*dep))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            (id.clone(), deps)
        })
        .collect()
}

/// Ana RimWorld 4-Tier sıralama
///
/// `active_order` çağıranın mevcut aktif sırasıdır; bağımsız modlar bu sırayı
/// korur, aynı girdi her çağrıda aynı çıktıyı verir.
pub fn rimworld_sort(
    active_package_ids: &HashSet<String>,
    active_order: &[String],
    deps_graph: &HashMap<String, Vec<String>>,
    rev_deps_graph: &HashMap<String, Vec<String>>,
) -> Result<Vec<String>, Vec<(String, String)>> {
    // Aktif sıradan deterministik öncelik indeksi kur (ilk görülen indeks geçerli).
    let mut order_index: HashMap<String, usize> = HashMap::new();
    for (index, id) in active_order.iter().enumerate() {
        let key = id.trim().to_lowercase();
        order_index.entry(key).or_insert(index);
    }

    // 1. Sadece aktif modları filtrele
    let active_deps = filter_graph_to_active(deps_graph, active_package_ids);

    // 2. Tier'ları oluştur — her mod TAM OLARAK tek tier'a girer.
    let tier0 = collect_tier_mods(&TIER_ZERO_MODS, active_package_ids);

    let mut tier1 = collect_tier_mods(&TIER_ONE_MODS, active_package_ids);
    tier1.retain(|id| !tier0.contains(id));

    let tier0_1: HashSet<String> = tier0.union(&tier1).cloned().collect();

    let mut tier3 = collect_tier_three_mods(active_package_ids, rev_deps_graph);
    tier3.retain(|id| !tier0_1.contains(id));

    let mut tiered: HashSet<String> = tier0_1.clone();
    tiered.extend(tier3.iter().cloned());

    let tier2: HashSet<String> = active_package_ids
        .difference(&tiered)
        .cloned()
        .collect();

    // 3. Her tier'ı sırayla sırala (Tier 0 → 1 → 2 → 3)
    let mut result: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut duplicates: Vec<String> = Vec::new();
    for tier_set in [&tier0, &tier1, &tier2, &tier3] {
        let tier_graph = extract_tier_subgraph(&active_deps, tier_set);
        match topological_sort(&tier_graph, &order_index) {
            Ok(sorted) => {
                for id in sorted {
                    if seen.insert(id.clone()) {
                        result.push(id);
                    } else if !duplicates.contains(&id) {
                        duplicates.push(id);
                    }
                }
            }
            Err(cycles) => return Err(cycles),
        }
    }

    // 4. Çıktıyı giriş kümesiyle doğrula: eksik, fazla veya mükerrer kimlik varsa sıralama durur.
    let mut problems: Vec<(String, String)> = Vec::new();
    let mut missing: Vec<String> = active_package_ids.difference(&seen).cloned().collect();
    let mut extra: Vec<String> = seen.difference(active_package_ids).cloned().collect();
    missing.sort();
    extra.sort();
    duplicates.sort();
    for id in missing {
        problems.push(("eksik".to_string(), id));
    }
    for id in extra {
        problems.push(("fazla".to_string(), id));
    }
    for id in duplicates {
        problems.push(("mukerrer".to_string(), id));
    }
    if !problems.is_empty() {
        return Err(problems);
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    fn active_set(order: &[String]) -> HashSet<String> {
        order.iter().cloned().collect()
    }

    #[test]
    fn bagimsiz_modlar_aktif_sirayi_korur_ve_sonuc_deterministik() {
        let active_order = ids(&["z.mod", "a.mod", "m.mod", "b.mod"]);
        let set = active_set(&active_order);
        let deps: HashMap<String, Vec<String>> = HashMap::new();
        let rev: HashMap<String, Vec<String>> = HashMap::new();

        let first = rimworld_sort(&set, &active_order, &deps, &rev)
            .expect("bağımsız modlar sıralanabilmeliydi");
        assert_eq!(first, active_order, "bağımsız modlar aktif sırayı korumalı");

        for _ in 0..10 {
            let again = rimworld_sort(&set, &active_order, &deps, &rev)
                .expect("tekrar sıralama başarılı olmalı");
            assert_eq!(again, first, "aynı girdi aynı çıktıyı vermeli");
        }
    }

    #[test]
    fn bagimlilik_once_gelir_ve_sonuc_deterministik() {
        let active_order = ids(&["c.mod", "a.mod", "b.mod"]);
        let set = active_set(&active_order);

        let mut deps: HashMap<String, Vec<String>> = HashMap::new();
        deps.insert("c.mod".to_string(), vec!["b.mod".to_string()]);
        let mut rev: HashMap<String, Vec<String>> = HashMap::new();
        rev.insert("b.mod".to_string(), vec!["c.mod".to_string()]);

        let first = rimworld_sort(&set, &active_order, &deps, &rev)
            .expect("bağımlılık sıralaması başarılı olmalı");
        let b = first.iter().position(|id| id == "b.mod").expect("b.mod çıktıda olmalı");
        let c = first.iter().position(|id| id == "c.mod").expect("c.mod çıktıda olmalı");
        assert!(b < c, "b.mod, c.mod'dan önce gelmeli: {:?}", first);

        for _ in 0..10 {
            let again = rimworld_sort(&set, &active_order, &deps, &rev)
                .expect("tekrar sıralama başarılı olmalı");
            assert_eq!(again, first, "aynı girdi aynı çıktıyı vermeli");
        }
    }

    #[test]
    fn dongu_hatasi_deterministik_doner() {
        let active_order = ids(&["y.mod", "x.mod"]);
        let set = active_set(&active_order);

        let mut deps: HashMap<String, Vec<String>> = HashMap::new();
        deps.insert("x.mod".to_string(), vec!["y.mod".to_string()]);
        deps.insert("y.mod".to_string(), vec!["x.mod".to_string()]);

        let first = rimworld_sort(&set, &active_order, &deps, &HashMap::new())
            .expect_err("döngü hata dönmeli");
        for _ in 0..10 {
            let again = rimworld_sort(&set, &active_order, &deps, &HashMap::new())
                .expect_err("döngü hata dönmeli");
            assert_eq!(again, first, "döngü hatası da deterministik olmalı");
        }
    }
}
