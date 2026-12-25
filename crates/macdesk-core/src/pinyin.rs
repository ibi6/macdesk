//! Launchpad search matching for Chinese names, full pinyin, initials, and mixed input.
//! Readings are supplied by the caller so this crate stays free of Windows ICU.

use std::collections::HashSet;

pub fn han(c: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&c)
}

struct Unit<'a> {
    c: char,
    head: bool,
    say: Vec<&'a str>,
}

fn units<'a>(name: &str, read: &'a str) -> Vec<Unit<'a>> {
    let mut readings = read.split(' ').filter(|s| !s.is_empty());
    let mut out = Vec::new();
    let mut prev = ' ';
    for c in name.chars() {
        let head = han(c)
            || !prev.is_alphanumeric()
            || han(prev)
            || (c.is_uppercase() && prev.is_lowercase())
            || (c.is_numeric() != prev.is_numeric());
        if c.is_alphanumeric() {
            let say = if han(c) {
                readings
                    .next()
                    .map(|s| s.split('/').filter(|part| !part.is_empty()).collect())
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            out.push(Unit {
                c: c.to_lowercase().next().unwrap_or(c),
                head,
                say,
            });
        }
        prev = c;
    }
    out
}

fn eat(units: &[Unit], i: usize, query: &[char], whole: bool, dead: &mut HashSet<(usize, usize)>) -> bool {
    if query.is_empty() {
        return !whole || i == units.len();
    }
    let Some(unit) = units.get(i) else {
        return false;
    };
    if !dead.insert((i, query.len())) {
        return false;
    }
    let mut matched = unit.c == query[0] && eat(units, i + 1, &query[1..], whole, dead);
    if !matched && !han(unit.c) {
        if let Some(next) = (i + 1..units.len()).find(|&j| units[j].head) {
            matched = query[0] == unit.c && eat(units, next, &query[1..], whole, dead);
        }
    }
    if !matched {
        for syllable in &unit.say {
            let n = syllable
                .chars()
                .zip(query.iter())
                .take_while(|(a, b)| a == *b)
                .count();
            if n == 0 {
                continue;
            }
            // Full syllable, a trailing partial syllable, or just the initial.
            if (n == syllable.len() && eat(units, i + 1, &query[n..], whole, dead))
                || (n == query.len() && eat(units, i + 1, &query[n..], whole, dead))
                || eat(units, i + 1, &query[1..], whole, dead)
                || (n > 1
                    && syllable.as_bytes().get(1) == Some(&b'h')
                    && eat(units, i + 1, &query[2..], whole, dead))
            {
                matched = true;
                break;
            }
        }
    }
    matched
}

/// 0 = whole name, 1 = prefix, 2 = later word. `None` means no pinyin/initials match.
pub fn hit(name: &str, read: &str, query: &str) -> Option<u8> {
    let query: Vec<char> = query
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .map(|c| if c == 'ü' { 'v' } else { c })
        .collect();
    if query.is_empty() {
        return None;
    }
    let units = units(name, read);
    if eat(&units, 0, &query, true, &mut HashSet::new()) {
        return Some(0);
    }
    let mut dead = HashSet::new();
    if eat(&units, 0, &query, false, &mut dead) {
        return Some(1);
    }
    (query.len() > 1
        && (1..units.len()).any(|i| units[i].head && eat(&units, i, &query, false, &mut dead)))
    .then_some(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_wechat_by_pinyin_initials_and_mixed_input() {
        let hit = |q| hit("微信", "wei xin", q);
        for q in ["wx", "weixin", "wei xin", "微信", "WeiXin", "weix", "wxin"] {
            assert_eq!(hit(q), Some(0), "{q}");
        }
        for q in ["w", "wei", "微"] {
            assert_eq!(hit(q), Some(1), "{q}");
        }
        assert_eq!(super::hit("企业微信", "qi ye wei xin", "weixin"), Some(2));
        assert_eq!(super::hit("企业微信", "qi ye wei xin", "qywx"), Some(0));
    }

    #[test]
    fn matches_english_word_initials_and_rejects_noise() {
        assert!(hit("Visual Studio Code", "", "vsc").is_some());
        assert!(hit("Visual Studio Code", "", "vscode").is_some());
        assert_eq!(hit("微信", "wei xin", "wxx"), None);
        assert_eq!(hit("微信", "wei xin", "x"), None);
    }
}
