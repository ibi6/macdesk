(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MacDeskLunar = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LUNAR_DAYS = [
    '', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
    '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
    '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十',
  ];

  const ZODIACS = ['鼠', '牛', '虎', '兔', '龙', '蛇', '马', '羊', '猴', '鸡', '狗', '猪'];

  const SOLAR_TERMS = [
    '小寒', '大寒', '立春', '雨水', '惊蛰', '春分',
    '清明', '谷雨', '立夏', '小满', '芒种', '夏至',
    '小暑', '大暑', '立秋', '处暑', '白露', '秋分',
    '寒露', '霜降', '立冬', '小雪', '大雪', '冬至',
  ];

  // Standard 24-solar-term minute offsets from 1900-01-06 02:05 UTC (valid 1900-2100)
  const SOLAR_TERM_INFO = [
    0, 21208, 42467, 63836, 85337, 107014, 128867, 150921,
    173149, 195551, 218072, 240693, 263343, 285989, 308563, 331033,
    353350, 375494, 397447, 419210, 440795, 462224, 483532, 504758,
  ];

  const LUNAR_FESTIVALS = {
    '正月-1': '春节',
    '正月-15': '元宵',
    '二月-2': '龙抬头',
    '五月-5': '端午',
    '七月-7': '七夕',
    '七月-15': '中元',
    '八月-15': '中秋',
    '九月-9': '重阳',
    '腊月-8': '腊八',
    '腊月-23': '小年',
  };

  let lunarFmt = null;
  function getFormatter() {
    if (!lunarFmt) {
      lunarFmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
    }
    return lunarFmt;
  }

  const termCache = new Map();
  function getSolarTermMap(year) {
    if (termCache.has(year)) return termCache.get(year);
    const map = new Map();
    if (year >= 1900 && year <= 2100) {
      const base = Date.UTC(1900, 0, 6, 2, 5);
      for (let i = 0; i < 24; i++) {
        const ms = 31556925974.7 * (year - 1900) + SOLAR_TERM_INFO[i] * 60000 + base;
        // Convert UTC timestamp to China Standard Time (UTC+8) calendar date
        const cst = new Date(ms + 8 * 3600000);
        const m = cst.getUTCMonth() + 1;
        const d = cst.getUTCDate();
        map.set(`${m}-${d}`, SOLAR_TERMS[i]);
      }
    }
    termCache.set(year, map);
    return map;
  }

  function rawLunarParts(year, month1, day) {
    // Use noon local time so DST/midnight boundaries never shift the day
    const dt = new Date(year, month1 - 1, day, 12, 0, 0);
    const parts = getFormatter().formatToParts(dt);
    let relatedYear = year;
    let yearName = '';
    let monthName = '';
    let dayNum = 1;
    for (const p of parts) {
      if (p.type === 'relatedYear') relatedYear = Number(p.value) || year;
      else if (p.type === 'yearName') yearName = p.value || '';
      else if (p.type === 'month') monthName = p.value || '';
      else if (p.type === 'day') dayNum = Number(p.value) || 1;
    }
    // Normalize month names if any ICU locale returns numeric forms
    if (monthName === '一月' || monthName === '1月') monthName = '正月';
    else if (monthName === '十一月' || monthName === '11月') monthName = '冬月';
    else if (monthName === '十二月' || monthName === '12月') monthName = '腊月';
    return { relatedYear, yearName, monthName, dayNum };
  }

  function getLunarInfo(year, month1, day) {
    const p = rawLunarParts(year, month1, day);
    const isLeap = p.monthName.startsWith('闰');
    const dayText = LUNAR_DAYS[p.dayNum] || String(p.dayNum);
    const zodiacIdx = ((p.relatedYear - 4) % 12 + 12) % 12;
    const zodiac = ZODIACS[zodiacIdx] || '';

    let festival = !isLeap ? (LUNAR_FESTIVALS[`${p.monthName}-${p.dayNum}`] || '') : '';
    // Check 除夕 (New Year's Eve: tomorrow is 正月初一)
    if (!festival && !isLeap && p.monthName === '腊月' && p.dayNum >= 29) {
      const nextDate = new Date(year, month1 - 1, day + 1, 12, 0, 0);
      const np = rawLunarParts(nextDate.getFullYear(), nextDate.getMonth() + 1, nextDate.getDate());
      if (np.monthName === '正月' && np.dayNum === 1) festival = '除夕';
    }

    const solarTerm = getSolarTermMap(year).get(`${month1}-${day}`) || '';
    const label = festival || solarTerm || (p.dayNum === 1 ? p.monthName : dayText);
    const isHighlight = Boolean(festival || solarTerm || p.dayNum === 1);
    const tag = festival || solarTerm;
    const fullText = `农历${p.yearName ? `${p.yearName}${zodiac}年 ` : ''}${p.monthName}${dayText}${tag ? ` · ${tag}` : ''}`;

    return {
      relatedYear: p.relatedYear,
      yearName: p.yearName,
      zodiac,
      monthName: p.monthName,
      dayNum: p.dayNum,
      dayText,
      isLeap,
      festival,
      solarTerm,
      label,
      isHighlight,
      fullText,
    };
  }

  return { getLunarInfo };
}));
