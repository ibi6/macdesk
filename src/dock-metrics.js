'use strict';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function effectiveDockHoverStyle(dockCfg) {
  const c = dockCfg || {};
  const hs = c.hoverStyle;
  if (hs === 'wave' || hs === 'pop' || hs === 'lift' || hs === 'none') {
    if (c.magnify === false && (hs === 'wave' || hs === 'pop')) return 'lift';
    return hs;
  }
  return c.magnify === false ? 'lift' : 'wave';
}

/**
 * Compute exact Dock BrowserWindow height (DIP) for the current Dock configuration.
 * Gives full headroom for magnification + bounce + floating tooltip without allocating
 * unnecessary software framebuffer rows when magnification is off or small.
 */
function computeDockWinHeight(dockCfg) {
  const c = dockCfg || {};
  const iconSize = clamp(Number(c.iconSize || 50), 28, 72);
  const bottomOffset = clamp(Number(c.bottomOffset ?? 6), 0, 20);
  const hs = effectiveDockHoverStyle(c);
  const usesMag = hs === 'wave' || hs === 'pop';
  const magSize = clamp(Number(c.magnifySize || 84), 52, 118);
  const maxVisIcon = usesMag
    ? Math.max(iconSize, magSize)
    : (hs === 'lift' ? iconSize + 10 : iconSize);
  return clamp(Math.ceil(maxVisIcon + bottomOffset + 76), 132, 204);
}

/**
 * Compute exact horizontal half-expansion (DIP) of the magnified Dock shelf
 * from the analytical Gaussian wave sum so outermost icons (Finder/Trash) are
 * never dropped from the hit-rect while keeping desktop clicks beside Dock free.
 */
function computeMagnifyPadX({
  restCenters,
  base,
  maxSz,
  hoverStyle,
  magnifyRange = 1.95,
  restBarW = 0,
  viewportW = 0,
}) {
  const usesMag = hoverStyle === 'wave' || hoverStyle === 'pop';
  if (!usesMag || !Array.isArray(restCenters) || restCenters.length === 0 || maxSz <= base) {
    return 4;
  }
  const rangeMul = clamp(Number(magnifyRange ?? 1.95), 1.0, 3.2);
  const sigma = Math.max(1, base * (hoverStyle === 'pop' ? Math.max(0.75, rangeMul * 0.5) : rangeMul));
  const invTwoSigmaSq = 1 / (2 * sigma * sigma);
  const extraPerIcon = maxSz - base;
  let totalExtra = 0;
  for (let i = 0; i < restCenters.length; i++) {
    const c = Number(restCenters[i]) || 0;
    totalExtra += extraPerIcon * Math.exp(-(c * c) * invTwoSigmaSq);
  }
  const rawPad = Math.ceil(totalExtra / 2) + 10;
  const maxAvail = viewportW > 0 && restBarW > 0
    ? Math.max(12, Math.floor((viewportW - restBarW) / 2))
    : 240;
  return clamp(rawPad, 12, maxAvail);
}

/**
 * Evict expired entries and enforce an upper bound on a Map whose values carry `{ at: timestamp }`.
 * Returns number of removed entries.
 */
function pruneTtlMap(map, ttlMs, maxEntries, now = Date.now()) {
  if (!(map instanceof Map)) return 0;
  let removed = 0;
  if (ttlMs > 0) {
    for (const [k, v] of map.entries()) {
      if (!v || typeof v.at !== 'number' || (now - v.at) >= ttlMs) {
        map.delete(k);
        removed++;
      }
    }
  }
  if (maxEntries > 0 && map.size > maxEntries) {
    const excess = map.size - maxEntries;
    let i = 0;
    for (const k of map.keys()) {
      map.delete(k);
      removed++;
      if (++i >= excess) break;
    }
  }
  return removed;
}

module.exports = {
  effectiveDockHoverStyle,
  computeDockWinHeight,
  computeMagnifyPadX,
  pruneTtlMap,
};
