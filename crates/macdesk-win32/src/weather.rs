use crate::winhttp::http_get_with_headers;
use macdesk_core::state::WeatherSnapshot;
use serde::Deserialize;

/// Built-in coordinates for major Chinese & international cities so common cities resolve in 0ms
/// without a separate geocoding network round-trip.
const KNOWN_CITIES: &[(&[&str], &str, f64, f64)] = &[
    (&["北京", "北京市", "beijing"], "北京", 39.9042, 116.4074),
    (&["上海", "上海市", "shanghai"], "上海", 31.2304, 121.4737),
    (&["广州", "广州市", "guangzhou"], "广州", 23.1291, 113.2644),
    (&["深圳", "深圳市", "shenzhen"], "深圳", 22.5431, 114.0579),
    (&["杭州", "杭州市", "hangzhou"], "杭州", 30.2741, 120.1551),
    (&["南京", "南京市", "nanjing"], "南京", 32.0603, 118.7969),
    (&["苏州", "苏州市", "suzhou"], "苏州", 31.2989, 120.5853),
    (&["成都", "成都市", "chengdu"], "成都", 30.5728, 104.0668),
    (&["重庆", "重庆市", "chongqing"], "重庆", 29.4316, 106.9123),
    (&["武汉", "武汉市", "wuhan"], "武汉", 30.5928, 114.3055),
    (&["西安", "西安市", "xian", "xi'an"], "西安", 34.3416, 108.9398),
    (&["天津", "天津市", "tianjin"], "天津", 39.3434, 117.3616),
    (&["长沙", "长沙市", "changsha"], "长沙", 28.2282, 112.9388),
    (&["郑州", "郑州市", "zhengzhou"], "郑州", 34.7466, 113.6253),
    (&["青岛", "青岛市", "qingdao"], "青岛", 36.0671, 120.3826),
    (&["大连", "大连市", "dalian"], "大连", 38.9140, 121.6147),
    (&["厦门", "厦门市", "xiamen"], "厦门", 24.4798, 118.0894),
    (&["福州", "福州市", "fuzhou"], "福州", 26.0745, 119.2965),
    (&["合肥", "合肥市", "hefei"], "合肥", 31.8206, 117.2272),
    (&["济南", "济南市", "jinan"], "济南", 36.6512, 117.1201),
    (&["沈阳", "沈阳市", "shenyang"], "沈阳", 41.8057, 123.4315),
    (&["哈尔滨", "哈尔滨市", "harbin"], "哈尔滨", 45.8038, 126.5349),
    (&["长春", "长春市", "changchun"], "长春", 43.8171, 125.3235),
    (&["昆明", "昆明市", "kunming"], "昆明", 24.8801, 102.8329),
    (&["贵阳", "贵阳市", "guiyang"], "贵阳", 26.6470, 106.6302),
    (&["南宁", "南宁市", "nanning"], "南宁", 22.8170, 108.3665),
    (&["海口", "海口市", "haikou"], "海口", 20.0440, 110.1999),
    (&["三亚", "三亚市", "sanya"], "三亚", 18.2528, 109.5119),
    (&["兰州", "兰州市", "lanzhou"], "兰州", 36.0611, 103.8343),
    (&["乌鲁木齐", "乌鲁木齐市", "urumqi"], "乌鲁木齐", 43.8256, 87.6168),
    (&["呼和浩特", "呼和浩特市", "hohhot"], "呼和浩特", 40.8414, 111.7519),
    (&["太原", "太原市", "taiyuan"], "太原", 37.8706, 112.5489),
    (&["石家庄", "石家庄市", "shijiazhuang"], "石家庄", 38.0428, 114.5149),
    (&["南昌", "南昌市", "nanchang"], "南昌", 28.6820, 115.8579),
    (&["无锡", "无锡市", "wuxi"], "无锡", 31.4912, 120.3119),
    (&["宁波", "宁波市", "ningbo"], "宁波", 29.8683, 121.5440),
    (&["佛山", "佛山市", "foshan"], "佛山", 23.0215, 113.1214),
    (&["东莞", "东莞市", "dongguan"], "东莞", 23.0207, 113.7518),
    (&["珠海", "珠海市", "zhuhai"], "珠海", 22.2710, 113.5767),
    (&["温州", "温州市", "wenzhou"], "温州", 27.9938, 120.6994),
    (&["香港", "hongkong", "hong kong"], "香港", 22.3193, 114.1694),
    (&["澳门", "macau", "macao"], "澳门", 22.1987, 113.5439),
    (&["台北", "台北市", "taipei"], "台北", 25.0330, 121.5654),
    (&["东京", "tokyo"], "东京", 35.6762, 139.6503),
    (&["首尔", "seoul"], "首尔", 37.5665, 126.9780),
    (&["新加坡", "singapore"], "新加坡", 1.3521, 103.8198),
    (&["伦敦", "london"], "伦敦", 51.5072, -0.1276),
    (&["纽约", "new york", "newyork"], "纽约", 40.7128, -74.0060),
];

pub fn normalize_weather_city_key(city: &str) -> String {
    let t = city.trim();
    if t.is_empty() || t == "自动定位" || t.eq_ignore_ascii_case("auto") {
        "auto".to_string()
    } else {
        t.to_ascii_lowercase()
    }
}

fn lookup_known_city(city: &str) -> Option<(&'static str, f64, f64)> {
    let low = city.trim().to_ascii_lowercase();
    if low.is_empty() {
        return None;
    }
    for &(aliases, label, lat, lon) in KNOWN_CITIES {
        if aliases.iter().any(|a| *a == low) {
            return Some((label, lat, lon));
        }
    }
    None
}

fn percent_encode_utf8(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push_str("%20"),
            _ => {
                out.push('%');
                out.push_str(&format!("{b:02X}"));
            }
        }
    }
    out
}

pub fn wmo_code_to_zh(code: i32) -> (&'static str, &'static str) {
    match code {
        0 => ("☀", "晴"),
        1 => ("🌤", "晴间多云"),
        2 => ("⛅", "多云"),
        3 => ("☁", "阴"),
        45 | 48 => ("🌫", "雾"),
        51 | 53 | 55 => ("🌦", "毛毛雨"),
        56 | 57 => ("🌧", "冻毛毛雨"),
        61 => ("🌧", "小雨"),
        63 => ("🌧", "中雨"),
        65 => ("🌧", "大雨"),
        66 | 67 => ("🌧", "冻雨"),
        71 => ("❄", "小雪"),
        73 => ("❄", "中雪"),
        75 => ("❄", "大雪"),
        77 => ("❄", "雪粒"),
        80..=82 => ("🌦", "阵雨"),
        85 | 86 => ("❄", "阵雪"),
        95 => ("⛈", "雷阵雨"),
        96 | 99 => ("⛈", "雷暴冰雹"),
        _ => ("⛅", "多云"),
    }
}

#[derive(Deserialize)]
struct IpApiResp {
    #[serde(default)]
    status: String,
    #[serde(default)]
    city: String,
    #[serde(default)]
    lat: f64,
    #[serde(default)]
    lon: f64,
}

#[derive(Deserialize)]
struct IpSbResp {
    #[serde(default)]
    city: String,
    #[serde(default)]
    latitude: f64,
    #[serde(default)]
    longitude: f64,
}

fn auto_detect_city_coords() -> Option<(String, f64, f64)> {
    // Primary: HTTPS geolocation (no plaintext HTTP leakage)
    if let Ok(body) = http_get_with_headers(
        "https://api.ip.sb/geoip",
        "Accept: application/json\r\n",
        4_500,
    ) {
        if let Ok(resp) = serde_json::from_str::<IpSbResp>(&body) {
            if !resp.city.trim().is_empty() {
                return Some((resp.city.trim().to_string(), resp.latitude, resp.longitude));
            }
        }
    }
    // Fallback: ip-api.com (Chinese city labels if HTTPS ip.sb unavailable)
    if let Ok(body) = http_get_with_headers(
        "http://ip-api.com/json/?lang=zh-CN&fields=status,city,lat,lon",
        "Accept: application/json\r\n",
        4_500,
    ) {
        if let Ok(resp) = serde_json::from_str::<IpApiResp>(&body) {
            if resp.status == "success" && !resp.city.trim().is_empty() {
                let clean = resp.city.trim().trim_end_matches('市').to_string();
                return Some((clean, resp.lat, resp.lon));
            }
        }
    }
    None
}

#[derive(Deserialize)]
struct GeoSearchResp {
    #[serde(default)]
    results: Vec<GeoResult>,
}

#[derive(Deserialize)]
struct GeoResult {
    #[serde(default)]
    name: String,
    latitude: f64,
    longitude: f64,
}

fn geocode_city(city: &str) -> Option<(String, f64, f64)> {
    let encoded = percent_encode_utf8(city.trim());
    let url = format!(
        "https://geocoding-api.open-meteo.com/v1/search?name={encoded}&count=1&language=zh&format=json"
    );
    let body = http_get_with_headers(&url, "Accept: application/json\r\n", 6_000).ok()?;
    let parsed: GeoSearchResp = serde_json::from_str(&body).ok()?;
    let first = parsed.results.into_iter().next()?;
    let label = if first.name.trim().is_empty() {
        city.trim().to_string()
    } else {
        first.name.trim().to_string()
    };
    Some((label, first.latitude, first.longitude))
}

#[derive(Deserialize)]
struct OpenMeteoForecast {
    current: Option<OpenMeteoCurrent>,
    daily: Option<OpenMeteoDaily>,
}

#[derive(Deserialize)]
struct OpenMeteoCurrent {
    temperature_2m: f64,
    #[serde(default)]
    relative_humidity_2m: f64,
    #[serde(default)]
    weather_code: i32,
    #[serde(default)]
    wind_speed_10m: f64,
}

#[derive(Deserialize)]
struct OpenMeteoDaily {
    #[serde(default)]
    temperature_2m_max: Vec<f64>,
    #[serde(default)]
    temperature_2m_min: Vec<f64>,
}

fn parse_open_meteo_response(city_label: &str, body: &str) -> Option<WeatherSnapshot> {
    let parsed: OpenMeteoForecast = serde_json::from_str(body).ok()?;
    let cur = parsed.current?;
    let (icon, cond) = wmo_code_to_zh(cur.weather_code);
    let min_c = parsed
        .daily
        .as_ref()
        .and_then(|d| d.temperature_2m_min.first())
        .map(|v| v.round() as i32);
    let max_c = parsed
        .daily
        .as_ref()
        .and_then(|d| d.temperature_2m_max.first())
        .map(|v| v.round() as i32);
    Some(WeatherSnapshot {
        city: city_label.to_string(),
        temp_c: cur.temperature_2m.round() as i32,
        min_c,
        max_c,
        humidity: cur.relative_humidity_2m.round().clamp(0.0, 100.0) as u8,
        wind_kmh: cur.wind_speed_10m.round().clamp(0.0, 200.0) as u8,
        condition: cond.to_string(),
        icon: icon.to_string(),
        updated_at: chrono::Local::now().format("%H:%M").to_string(),
        ok: true,
        error: String::new(),
    })
}

fn fetch_open_meteo(city_label: &str, lat: f64, lon: f64) -> Option<WeatherSnapshot> {
    let url = format!(
        "https://api.open-meteo.com/v1/forecast?latitude={lat:.4}&longitude={lon:.4}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1"
    );
    let body = http_get_with_headers(&url, "Accept: application/json\r\n", 7_000).ok()?;
    parse_open_meteo_response(city_label, &body)
}

#[derive(Deserialize)]
struct WttrResp {
    #[serde(default)]
    current_condition: Vec<WttrCurrent>,
    #[serde(default)]
    weather: Vec<WttrDay>,
}

#[derive(Deserialize)]
struct WttrCurrent {
    #[serde(rename = "temp_C", default)]
    temp_c: String,
    #[serde(default)]
    humidity: String,
    #[serde(rename = "windspeedKmph", default)]
    wind_kmph: String,
    #[serde(rename = "weatherCode", default)]
    weather_code: String,
    #[serde(default)]
    lang_zh: Vec<WttrVal>,
}

#[derive(Deserialize)]
struct WttrDay {
    #[serde(rename = "mintempC", default)]
    min_c: String,
    #[serde(rename = "maxtempC", default)]
    max_c: String,
}

#[derive(Deserialize)]
struct WttrVal {
    #[serde(default)]
    value: String,
}

fn fetch_wttr_fallback(city: &str) -> Option<WeatherSnapshot> {
    let q = if city.trim().is_empty() || city.trim() == "自动定位" {
        String::new()
    } else {
        percent_encode_utf8(city.trim())
    };
    let url = format!("https://wttr.in/{q}?format=j1&lang=zh");
    let body = http_get_with_headers(&url, "Accept: application/json\r\n", 7_000).ok()?;
    let parsed: WttrResp = serde_json::from_str(&body).ok()?;
    let cur = parsed.current_condition.first()?;
    let temp_c: i32 = cur.temp_c.trim().parse().ok()?;
    let humidity: u8 = cur.humidity.trim().parse().unwrap_or(50);
    let wind_kmh: u8 = cur.wind_kmph.trim().parse().unwrap_or(0);
    let wcode: i32 = cur.weather_code.trim().parse().unwrap_or(116);
    let icon = match wcode {
        113 => "☀",
        116 => "⛅",
        119 | 122 => "☁",
        143 | 248 | 260 => "🌫",
        200 | 386 | 389 | 392 | 395 => "⛈",
        179 | 182 | 185 | 227 | 230 | 323..=338 | 368..=377 => "❄",
        _ => "🌧",
    };
    let cond = cur
        .lang_zh
        .first()
        .map(|v| v.value.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("多云")
        .to_string();
    let min_c = parsed.weather.first().and_then(|d| d.min_c.trim().parse().ok());
    let max_c = parsed.weather.first().and_then(|d| d.max_c.trim().parse().ok());
    Some(WeatherSnapshot {
        city: if city.trim().is_empty() || city.trim() == "自动定位" {
            "本地天气".to_string()
        } else {
            city.trim().to_string()
        },
        temp_c,
        min_c,
        max_c,
        humidity,
        wind_kmh,
        condition: cond,
        icon: icon.to_string(),
        updated_at: chrono::Local::now().format("%H:%M").to_string(),
        ok: true,
        error: String::new(),
    })
}

/// Fetches real-time weather for any user-specified Chinese/global city (or auto-detects city via IP
/// when `city` is empty / `"自动定位"`). Uses zero-API-key Open-Meteo with `wttr.in` fallback.
pub fn fetch_weather_for_city(city: &str) -> WeatherSnapshot {
    let trimmed = city.trim();
    let is_auto = trimmed.is_empty() || trimmed == "自动定位" || trimmed.eq_ignore_ascii_case("auto");

    let resolved = if is_auto {
        auto_detect_city_coords()
    } else if let Some((lbl, lat, lon)) = lookup_known_city(trimmed) {
        Some((lbl.to_string(), lat, lon))
    } else {
        geocode_city(trimmed)
    };

    if let Some((label, lat, lon)) = resolved {
        if let Some(snap) = fetch_open_meteo(&label, lat, lon) {
            return snap;
        }
    }

    if let Some(snap) = fetch_wttr_fallback(trimmed) {
        return snap;
    }

    WeatherSnapshot {
        city: if is_auto {
            "定位失败".to_string()
        } else {
            trimmed.to_string()
        },
        ok: false,
        error: "暂无法获取天气（请检查网络或点击切换城市）".to_string(),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_cities_and_url_encoding_work() {
        let (name, lat, lon) = lookup_known_city("上海").expect("shanghai");
        assert_eq!(name, "上海");
        assert!(lat > 30.0 && lon > 120.0);
        assert_eq!(percent_encode_utf8("上海"), "%E4%B8%8A%E6%B5%B7");
        assert_eq!(normalize_weather_city_key("自动定位"), "auto");
        assert_eq!(normalize_weather_city_key("  HangZhou "), "hangzhou");
    }

    #[test]
    fn parses_open_meteo_payload_cleanly() {
        let json = r#"{
            "current": {
                "temperature_2m": 22.6,
                "relative_humidity_2m": 58.2,
                "weather_code": 2,
                "wind_speed_10m": 11.4
            },
            "daily": {
                "temperature_2m_max": [26.3],
                "temperature_2m_min": [16.8]
            }
        }"#;
        let snap = parse_open_meteo_response("杭州", json).expect("parsed");
        assert!(snap.ok);
        assert_eq!(snap.city, "杭州");
        assert_eq!(snap.temp_c, 23);
        assert_eq!(snap.min_c, Some(17));
        assert_eq!(snap.max_c, Some(26));
        assert_eq!(snap.humidity, 58);
        assert_eq!(snap.condition, "多云");
        assert_eq!(snap.icon, "⛅");
    }
}
