//! .NET derlemesindeki (DLL) tür adlarını okur (ECMA-335 metadata, yalnız TypeDef tablosu).
//! Hata kaydındaki sınıf adını, o sınıfı gerçekten tanımlayan modla eşlemek için kullanılır.

fn u16_at(d: &[u8], at: usize) -> Option<usize> {
    Some(u16::from_le_bytes(d.get(at..at + 2)?.try_into().ok()?) as usize)
}

fn u32_at(d: &[u8], at: usize) -> Option<usize> {
    Some(u32::from_le_bytes(d.get(at..at + 4)?.try_into().ok()?) as usize)
}

fn cstr(d: &[u8], at: usize) -> Option<&str> {
    let rest = d.get(at..)?;
    std::str::from_utf8(&rest[..rest.iter().position(|&b| b == 0)?]).ok()
}

/// Derlemenin tanımladığı türler: `Ad.Alani.Sinif` (iç içe türlerde ad alanı yoktur, atlanır).
/// .NET derlemesi değilse veya bozuksa `None`.
pub fn defined_types(d: &[u8]) -> Option<Vec<String>> {
    if d.get(..2)? != b"MZ" {
        return None;
    }
    let pe = u32_at(d, 0x3c)?;
    if d.get(pe..pe + 4)? != b"PE\0\0" {
        return None;
    }
    let section_count = u16_at(d, pe + 6)?;
    let optional_size = u16_at(d, pe + 20)?;
    let optional = pe + 24;
    let directories = optional + if u16_at(d, optional)? == 0x20b { 112 } else { 96 };
    let sections = optional + optional_size;
    let to_offset = |rva: usize| {
        (0..section_count).find_map(|i| {
            let s = sections + i * 40;
            let (size, start, raw) = (u32_at(d, s + 16)?, u32_at(d, s + 12)?, u32_at(d, s + 20)?);
            (rva >= start && rva - start < size).then(|| raw + rva - start)
        })
    };

    let cli = to_offset(u32_at(d, directories + 14 * 8)?)?;
    let meta = to_offset(u32_at(d, cli + 8)?)?;
    if d.get(meta..meta + 4)? != b"BSJB" {
        return None;
    }
    let mut at = meta + 16 + u32_at(d, meta + 12)?;
    let stream_count = u16_at(d, at + 2)?;
    at += 4;
    let (mut tables, mut strings) = (None, None);
    for _ in 0..stream_count {
        let offset = meta + u32_at(d, at)?;
        let name = cstr(d, at + 8)?;
        match name {
            "#~" | "#-" => tables = Some(offset),
            "#Strings" => strings = Some(offset),
            _ => {}
        }
        at += 8 + (name.len() / 4 + 1) * 4;
    }
    let (tables, strings) = (tables?, strings?);

    let heap_sizes = *d.get(tables + 6)?;
    let valid = u64::from_le_bytes(d.get(tables + 8..tables + 16)?.try_into().ok()?);
    let mut rows = [0usize; 64];
    let mut at = tables + 24;
    for (i, count) in rows.iter_mut().enumerate() {
        if valid >> i & 1 == 1 {
            *count = u32_at(d, at)?;
            at += 4;
        }
    }
    if heap_sizes & 0x40 != 0 {
        at += 4;
    }
    let string = if heap_sizes & 1 != 0 { 4 } else { 2 };
    let guid = if heap_sizes & 2 != 0 { 4 } else { 2 };
    let index = |table: usize| if rows[table] > 0xffff { 4 } else { 2 };
    let coded = |of: &[usize]| if of.iter().any(|&t| rows[t] >= 1 << 14) { 4 } else { 2 };

    let module_row = 2 + string + guid * 3;
    let type_ref_row = coded(&[0, 0x1a, 0x23, 1]) + string * 2;
    let type_def_row = 4 + string * 2 + coded(&[2, 1, 0x1b]) + index(4) + index(6);
    let start = at + rows[0] * module_row + rows[1] * type_ref_row;
    let read_string = |at: usize| {
        let offset = if string == 4 { u32_at(d, at)? } else { u16_at(d, at)? };
        cstr(d, strings + offset)
    };

    let mut types = Vec::new();
    for i in 0..rows[2] {
        let row = start + i * type_def_row;
        let nested = u32_at(d, row)? & 7 >= 2;
        let (name, namespace) = (read_string(row + 4)?, read_string(row + 4 + string)?);
        if nested || name.starts_with('<') {
            continue;
        }
        types.push(if namespace.is_empty() { name.to_string() } else { format!("{namespace}.{name}") });
    }
    Some(types)
}

#[cfg(test)]
mod tests {
    use super::defined_types;

    #[test]
    fn rejects_garbage_without_panicking() {
        assert!(defined_types(b"").is_none());
        assert!(defined_types(b"MZ").is_none());
        let mut fake = vec![0xffu8; 4096];
        fake[..2].copy_from_slice(b"MZ");
        assert!(defined_types(&fake).is_none());
        fake[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        fake[64..68].copy_from_slice(b"PE\0\0");
        assert!(defined_types(&fake).is_none());
    }
}
