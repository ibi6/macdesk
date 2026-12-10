#[derive(Debug, Clone)]
pub struct Lyrics {
    lines: Vec<(i64, String)>,
}

impl Lyrics {
    pub fn parse(input: &str) -> Option<Self> {
        let mut lines = Vec::new();
        let mut offset = 0i64;
        for line in input.trim_start_matches('\u{feff}').lines() {
            if let Some(value) = line.trim().strip_prefix("[offset:").and_then(|line| line.strip_suffix(']')) {
                offset = value.trim().parse::<i32>().map(i64::from).unwrap_or(0);
                continue;
            }
            let mut timestamps = Vec::new();
            let mut remaining = line.trim();
            while let Some((stamp, rest)) = remaining.strip_prefix('[').and_then(|line| line.split_once(']')) {
                let Some(ms) = timestamp_ms(stamp) else { break };
                timestamps.push(ms);
                remaining = rest;
            }
            for ms in timestamps {
                lines.push((ms, remaining.trim().to_string()));
            }
        }
        if !lines.iter().any(|(_, line)| !line.is_empty()) {
            return None;
        }
        for (ms, _) in &mut lines {
            *ms -= offset;
        }
        lines.sort_by_key(|(ms, _)| *ms);
        Some(Self { lines })
    }

    pub fn line_at(&self, seconds: f64) -> Option<&str> {
        let position_ms = (seconds * 1000.0) as i64;
        let end = self.lines.partition_point(|(ms, _)| *ms <= position_ms);
        end.checked_sub(1).map(|index| self.lines[index].1.as_str())
    }

    pub fn next_line_time(&self, seconds: f64) -> Option<f64> {
        let position_ms = (seconds * 1000.0) as i64;
        let next = self.lines.partition_point(|(ms, _)| *ms <= position_ms);
        self.lines.get(next).map(|(ms, _)| *ms as f64 / 1000.0)
    }
}

fn timestamp_ms(stamp: &str) -> Option<i64> {
    let (minute, second) = stamp.split_once(':')?;
    let minute = minute.parse::<u16>().ok()?;
    let second = second.parse::<f64>().ok()?;
    if !(0.0..60.0).contains(&second) {
        return None;
    }
    Some(i64::from(minute) * 60_000 + (second * 1000.0).round() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_offsets_repeated_tags_and_instrumental_breaks() {
        let lyrics = Lyrics::parse("\u{feff}[00:01.00][00:03.50]歌词\n[00:02.00]\n[offset:100]").unwrap();
        assert_eq!(lyrics.line_at(0.8), None);
        assert_eq!(lyrics.line_at(0.9), Some("歌词"));
        assert_eq!(lyrics.line_at(1.9), Some(""));
        assert_eq!(lyrics.next_line_time(1.9), Some(3.4));
        assert_eq!(lyrics.next_line_time(3.4), None);
        assert_eq!(lyrics.line_at(3.4), Some("歌词"));
        assert!(Lyrics::parse("[ar:Artist]\nNo timestamps").is_none());
    }
}
