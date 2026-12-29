//! Small, bounded chroma estimate taken on upload, never on readback.
//! Input is premultiplied BGRA. Hue buckets avoid muddying split-color icons.
pub(super) fn sample(w: u32, h: u32, pixels: &[u8]) -> Option<[u8; 3]> {
    if w == 0 || h == 0 || w > 512 || h > 512 || pixels.len() < (w * h * 4) as usize {
        return None;
    }
    let mut bins = [[0u32; 4]; 12];
    const N: u32 = 10;
    for row in 0..N {
        let y = (2 * row + 1) * h / (2 * N);
        for col in 0..N {
            let x = (2 * col + 1) * w / (2 * N);
            let off = ((y * w + x) * 4) as usize;
            let a = pixels[off + 3] as i32;
            if a < 144 {
                continue;
            }
            let rgb = [2, 1, 0].map(|k| (pixels[off + k] as i32 * 255 / a).min(255));
            let [r, g, b] = rgb;
            let hi = r.max(g).max(b);
            let chroma = hi - r.min(g).min(b);
            if chroma < 36 || hi < 72 {
                continue;
            }
            let h2 = if hi == r {
                2 * (g - b)
            } else if hi == g {
                4 * chroma + 2 * (b - r)
            } else {
                8 * chroma + 2 * (r - g)
            };
            let idx = ((h2 + 12 * chroma + chroma / 2) / chroma % 12) as usize;
            let weight = (chroma * hi / 255) as u32;
            let bin = &mut bins[idx];
            bin[3] += weight;
            for j in 0..3 {
                bin[j] += rgb[j] as u32 * weight;
            }
        }
    }
    let b = bins.iter().max_by_key(|v| v[3])?;
    if b[3] < 130 {
        return None;
    }
    Some([0, 1, 2].map(|k| (b[k] / b[3]) as u8))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sample_ignores_gray_and_transparency() {
        for p in [
            [255, 255, 255, 255],
            [0, 0, 0, 255],
            [32, 0, 0, 32],
            [0, 0, 0, 0],
        ] {
            assert_eq!(sample(1, 1, &p), None);
        }
        assert!(sample(20, 20, &[]).is_none());
        assert!(sample(u32::MAX, 3, &[]).is_none());
    }
    #[test]
    fn sample_is_bgra_and_recovers_partial_coverage() {
        assert_eq!(sample(1, 1, &[7, 99, 242, 255]), Some([242, 99, 7]));
        assert_eq!(sample(1, 1, &[160, 80, 0, 160]), Some([0, 127, 255]));
    }
    #[test]
    fn minority_hue_does_not_desaturate_primary() {
        let p = [
            [250, 100, 5, 255],
            [0, 90, 223, 255],
            [250, 100, 5, 255],
            [250, 100, 5, 255],
        ]
        .concat();
        assert_eq!(sample(2, 2, &p), Some([5, 100, 250]));
    }
}
