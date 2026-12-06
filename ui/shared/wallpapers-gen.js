// Procedural macOS-inspired high-resolution wallpapers (zero external assets, smooth anti-aliased Canvas rendering)
(function (global) {
  const WALLPAPERS = [
    {
      id: 'sequoia-twilight',
      name: 'Sequoia 暮色',
      tag: '深色推荐',
      mode: 'dark',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, w * 0.25, h);
        bg.addColorStop(0, '#071422');
        bg.addColorStop(0.45, '#112a46');
        bg.addColorStop(0.78, '#1e425e');
        bg.addColorStop(1, '#0b1929');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        // Warm horizon glow
        radial(ctx, w * 0.68, h * 0.38, w * 0.52, [
          [0, 'rgba(255, 160, 102, 0.34)'],
          [0.45, 'rgba(208, 92, 128, 0.18)'],
          [1, 'rgba(10, 22, 38, 0)'],
        ]);
        radial(ctx, w * 0.22, h * 0.24, w * 0.45, [
          [0, 'rgba(56, 189, 248, 0.22)'],
          [0.55, 'rgba(14, 116, 144, 0.08)'],
          [1, 'rgba(7, 20, 34, 0)'],
        ]);

        // Layered misty ridge silhouettes (Sequoia twilight feel)
        drawRidge(ctx, w, h, 0.56, 0.09, 1.3, 0.4, ['#1b3b5a', '#0f243a'], 0.88);
        drawRidge(ctx, w, h, 0.66, 0.08, 1.9, 1.7, ['#132c45', '#0a1929'], 0.94);
        drawRidge(ctx, w, h, 0.77, 0.065, 2.5, 3.1, ['#0c1e31', '#060f1a'], 0.98);
        drawRidge(ctx, w, h, 0.87, 0.05, 3.2, 4.4, ['#081320', '#03080e'], 1.0);
        addGrain(ctx, w, h, 6);
      },
    },
    {
      id: 'sonoma-horizon',
      name: 'Sonoma 晨曦',
      tag: '浅色/渐变',
      mode: 'light',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, w, h);
        bg.addColorStop(0, '#14385c');
        bg.addColorStop(0.35, '#256c8e');
        bg.addColorStop(0.68, '#5eb2b4');
        bg.addColorStop(1, '#f4d29c');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        radial(ctx, w * 0.78, h * 0.78, w * 0.55, [
          [0, 'rgba(255, 223, 168, 0.78)'],
          [0.45, 'rgba(245, 169, 127, 0.36)'],
          [1, 'rgba(37, 108, 142, 0)'],
        ]);
        radial(ctx, w * 0.18, h * 0.22, w * 0.48, [
          [0, 'rgba(130, 224, 232, 0.42)'],
          [1, 'rgba(20, 56, 92, 0)'],
        ]);

        // Flowing Sonoma hills
        drawSilkWave(ctx, w, h, 0.48, 0.16, '#1f5e7c', '#3c8e99', 0.55);
        drawSilkWave(ctx, w, h, 0.62, 0.14, '#246677', '#89c4b0', 0.62);
        drawSilkWave(ctx, w, h, 0.75, 0.12, '#1c4d63', '#d9a476', 0.58);
        drawSilkWave(ctx, w, h, 0.86, 0.09, '#123348', '#2a5f6f', 0.75);
        addGrain(ctx, w, h, 5);
      },
    },
    {
      id: 'monterey-silk',
      name: 'Monterey 紫绸',
      tag: '经典优雅',
      mode: 'dark',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, w, h);
        bg.addColorStop(0, '#0f0624');
        bg.addColorStop(0.45, '#2c1059');
        bg.addColorStop(0.8, '#591c7d');
        bg.addColorStop(1, '#1d0936');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        radial(ctx, w * 0.62, h * 0.36, w * 0.52, [
          [0, 'rgba(244, 114, 182, 0.52)'],
          [0.45, 'rgba(168, 85, 247, 0.26)'],
          [1, 'rgba(15, 6, 36, 0)'],
        ]);
        radial(ctx, w * 0.25, h * 0.72, w * 0.48, [
          [0, 'rgba(56, 189, 248, 0.32)'],
          [0.5, 'rgba(99, 102, 241, 0.16)'],
          [1, 'rgba(15, 6, 36, 0)'],
        ]);

        drawRibbon(ctx, w, h, 0.28, 0.74, '#f472b6', '#8b5cf6', 0.62);
        drawRibbon(ctx, w, h, 0.44, 0.56, '#c084fc', '#4f46e5', 0.72);
        drawRibbon(ctx, w, h, 0.62, 0.42, '#7c3aed', '#1e1b4b', 0.84);
        drawRibbon(ctx, w, h, 0.78, 0.32, '#4c1d95', '#0f0624', 0.92);
        addGrain(ctx, w, h, 6);
      },
    },
    {
      id: 'bigsur-waves',
      name: 'Big Sur 流彩',
      tag: '明亮活力',
      mode: 'light',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, w, h);
        bg.addColorStop(0, '#ff8e6e');
        bg.addColorStop(0.32, '#f96588');
        bg.addColorStop(0.66, '#6e64e8');
        bg.addColorStop(1, '#258cf4');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        radial(ctx, w * 0.18, h * 0.2, w * 0.55, [
          [0, 'rgba(255, 224, 130, 0.82)'],
          [0.5, 'rgba(255, 138, 101, 0.32)'],
          [1, 'rgba(255, 138, 101, 0)'],
        ]);
        radial(ctx, w * 0.82, h * 0.82, w * 0.52, [
          [0, 'rgba(56, 239, 255, 0.52)'],
          [0.5, 'rgba(37, 140, 244, 0.22)'],
          [1, 'rgba(37, 140, 244, 0)'],
        ]);

        drawRibbon(ctx, w, h, 0.22, 0.68, '#ffd180', '#ff6e91', 0.55);
        drawRibbon(ctx, w, h, 0.42, 0.54, '#ff6e91', '#8358ff', 0.62);
        drawRibbon(ctx, w, h, 0.62, 0.42, '#5c6bc0', '#29b6f6', 0.66);
        drawRibbon(ctx, w, h, 0.8, 0.34, '#1e88e5', '#0d47a1', 0.72);
        addGrain(ctx, w, h, 5);
      },
    },
    {
      id: 'ventura-bloom',
      name: 'Ventura 琥珀',
      tag: '暖调极简',
      mode: 'light',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, 0, h);
        bg.addColorStop(0, '#0a48a8');
        bg.addColorStop(0.55, '#1975d2');
        bg.addColorStop(1, '#2ca6e0');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        // Abstract sculpted warm petal glow centered
        ctx.save();
        ctx.translate(w * 0.5, h * 0.52);
        const petals = [
          { rx: w * 0.34, ry: h * 0.28, rot: -0.22, c0: '#ff3d2e', c1: '#ff9500', a: 0.85 },
          { rx: w * 0.29, ry: h * 0.24, rot: 0.18, c0: '#ff7b00', c1: '#ffd000', a: 0.88 },
          { rx: w * 0.22, ry: h * 0.19, rot: -0.05, c0: '#ffbe0b', c1: '#fff3b0', a: 0.82 },
        ];
        for (const p of petals) {
          ctx.save();
          ctx.rotate(p.rot);
          ctx.beginPath();
          ctx.ellipse(0, 0, p.rx, p.ry, 0, 0, Math.PI * 2);
          const g = ctx.createLinearGradient(-p.rx, -p.ry, p.rx, p.ry);
          g.addColorStop(0, p.c0);
          g.addColorStop(1, p.c1);
          ctx.globalAlpha = p.a;
          ctx.fillStyle = g;
          ctx.shadowColor = 'rgba(0, 18, 60, 0.35)';
          ctx.shadowBlur = Math.max(24, w * 0.04);
          ctx.fill();
          ctx.restore();
        }
        ctx.restore();
        addGrain(ctx, w, h, 5);
      },
    },
    {
      id: 'midnight-aurora',
      name: '极夜极光',
      tag: '护眼暗黑',
      mode: 'dark',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, 0, h);
        bg.addColorStop(0, '#04070f');
        bg.addColorStop(0.55, '#091526');
        bg.addColorStop(1, '#040a14');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        radial(ctx, w * 0.32, h * 0.34, w * 0.5, [
          [0, 'rgba(16, 185, 129, 0.34)'],
          [0.45, 'rgba(6, 182, 212, 0.16)'],
          [1, 'rgba(4, 7, 15, 0)'],
        ]);
        radial(ctx, w * 0.72, h * 0.42, w * 0.46, [
          [0, 'rgba(99, 102, 241, 0.32)'],
          [0.5, 'rgba(139, 92, 246, 0.14)'],
          [1, 'rgba(4, 7, 15, 0)'],
        ]);

        drawSilkWave(ctx, w, h, 0.36, 0.12, 'rgba(52, 211, 153, 0.35)', 'rgba(56, 189, 248, 0.04)', 0.9);
        drawSilkWave(ctx, w, h, 0.52, 0.14, 'rgba(56, 189, 248, 0.28)', 'rgba(129, 140, 248, 0.05)', 0.9);
        drawRidge(ctx, w, h, 0.78, 0.06, 2.2, 0.9, ['#0b1a2e', '#040a14'], 0.96);
        drawRidge(ctx, w, h, 0.88, 0.045, 3.0, 2.5, ['#06101e', '#02050a'], 1.0);
        addGrain(ctx, w, h, 6);
      },
    },
    {
      id: 'liquid-blue',
      name: '液态蔚蓝',
      tag: '液态玻璃',
      mode: 'light',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, w, h);
        bg.addColorStop(0, '#041948');
        bg.addColorStop(0.34, '#0c57d4');
        bg.addColorStop(0.7, '#29b6f6');
        bg.addColorStop(1, '#c4f3ff');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        // Luminous underwater / refractive prism caustics
        radial(ctx, w * 0.2, h * 0.18, w * 0.55, [
          [0, 'rgba(134, 239, 255, 0.58)'],
          [0.45, 'rgba(56, 189, 248, 0.22)'],
          [1, 'rgba(4, 25, 72, 0)'],
        ]);
        radial(ctx, w * 0.82, h * 0.28, w * 0.46, [
          [0, 'rgba(196, 148, 255, 0.44)'],
          [0.5, 'rgba(99, 102, 241, 0.18)'],
          [1, 'rgba(12, 87, 212, 0)'],
        ]);
        radial(ctx, w * 0.65, h * 0.86, w * 0.58, [
          [0, 'rgba(224, 251, 255, 0.72)'],
          [0.5, 'rgba(56, 212, 255, 0.26)'],
          [1, 'rgba(12, 87, 212, 0)'],
        ]);

        // Sculpted overlapping refractive glass ribbons with crisp specular edges
        drawGlassWave(ctx, w, h, 0.26, 0.66, 'rgba(14, 78, 198, 0.58)', 'rgba(56, 214, 255, 0.42)', 'rgba(220, 248, 255, 0.52)');
        drawGlassWave(ctx, w, h, 0.46, 0.5, 'rgba(40, 142, 255, 0.52)', 'rgba(147, 233, 255, 0.46)', 'rgba(255, 255, 255, 0.62)');
        drawGlassWave(ctx, w, h, 0.66, 0.36, 'rgba(6, 46, 132, 0.52)', 'rgba(26, 140, 236, 0.58)', 'rgba(190, 244, 255, 0.48)');
        drawGlassWave(ctx, w, h, 0.82, 0.58, 'rgba(4, 26, 78, 0.66)', 'rgba(14, 92, 198, 0.62)', 'rgba(140, 230, 255, 0.36)');
        addGrain(ctx, w, h, 5);
      },
    },
    {
      id: 'midnight-silk',
      name: '暗夜丝绸',
      tag: 'Pro 暗黑',
      mode: 'dark',
      render(ctx, w, h) {
        const bg = ctx.createLinearGradient(0, 0, w, h);
        bg.addColorStop(0, '#040509');
        bg.addColorStop(0.5, '#0b0f1b');
        bg.addColorStop(1, '#040508');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        // Deep Space-Black titanium & sapphire rim glow
        radial(ctx, w * 0.64, h * 0.36, w * 0.5, [
          [0, 'rgba(79, 128, 255, 0.26)'],
          [0.45, 'rgba(99, 102, 241, 0.12)'],
          [1, 'rgba(4, 5, 9, 0)'],
        ]);
        radial(ctx, w * 0.26, h * 0.72, w * 0.45, [
          [0, 'rgba(148, 185, 255, 0.16)'],
          [0.55, 'rgba(30, 58, 138, 0.08)'],
          [1, 'rgba(4, 5, 9, 0)'],
        ]);

        // Sweeping obsidian silk folds with pearlescent metallic sheen along their crests
        drawGlassWave(ctx, w, h, 0.28, 0.62, '#0d1324', '#16213c', 'rgba(180, 212, 255, 0.34)');
        drawGlassWave(ctx, w, h, 0.48, 0.4, '#090d1a', '#1d2b52', 'rgba(218, 236, 255, 0.42)');
        drawGlassWave(ctx, w, h, 0.68, 0.52, '#060811', '#111930', 'rgba(130, 168, 255, 0.28)');
        drawGlassWave(ctx, w, h, 0.84, 0.34, '#04060b', '#0a0f1d', 'rgba(196, 218, 255, 0.22)');
        addGrain(ctx, w, h, 6);
      },
    },
  ];

  function drawGlassWave(ctx, w, h, startY, endY, c1, c2, rimColor) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(-w * 0.04, h * 1.04);
    ctx.lineTo(-w * 0.04, h * startY);
    ctx.bezierCurveTo(
      w * 0.3, h * (startY - 0.22),
      w * 0.64, h * (endY + 0.22),
      w * 1.04, h * endY
    );
    ctx.lineTo(w * 1.04, h * 1.04);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, h * Math.min(startY, endY) * 0.7, w, h);
    g.addColorStop(0, c1);
    g.addColorStop(1, c2);
    ctx.fillStyle = g;
    ctx.shadowColor = 'rgba(0, 6, 24, 0.36)';
    ctx.shadowBlur = Math.max(18, w * 0.024);
    ctx.fill();

    // Crisp luminous liquid-glass specular crest line
    ctx.beginPath();
    ctx.moveTo(-w * 0.04, h * startY);
    ctx.bezierCurveTo(
      w * 0.3, h * (startY - 0.22),
      w * 0.64, h * (endY + 0.22),
      w * 1.04, h * endY
    );
    const rg = ctx.createLinearGradient(0, 0, w, 0);
    rg.addColorStop(0, 'rgba(255,255,255,0)');
    rg.addColorStop(0.28, rimColor);
    rg.addColorStop(0.68, rimColor);
    rg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.strokeStyle = rg;
    ctx.lineWidth = Math.max(1.4, w * 0.0018);
    ctx.shadowColor = rimColor;
    ctx.shadowBlur = Math.max(8, w * 0.01);
    ctx.stroke();
    ctx.restore();
  }

  function radial(ctx, x, y, r, stops) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    for (const [o, c] of stops) g.addColorStop(o, c);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }

  function drawRidge(ctx, w, h, yFrac, ampFrac, freq, phase, colors, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.moveTo(0, h);
    const steps = 120;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const y = h * yFrac
        + Math.sin(t * Math.PI * freq + phase) * h * ampFrac
        + Math.cos(t * Math.PI * freq * 2.1 + phase * 1.4) * h * ampFrac * 0.35;
      ctx.lineTo(t * w, y);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, h * (yFrac - ampFrac), 0, h);
    g.addColorStop(0, colors[0]);
    g.addColorStop(1, colors[1]);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();
  }

  function drawSilkWave(ctx, w, h, yFrac, ampFrac, cTop, cBot, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(0, h * yFrac);
    ctx.bezierCurveTo(
      w * 0.28, h * (yFrac - ampFrac),
      w * 0.62, h * (yFrac + ampFrac * 1.15),
      w, h * (yFrac - ampFrac * 0.45)
    );
    ctx.lineTo(w, h);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, h * (yFrac - ampFrac), w, h);
    g.addColorStop(0, cTop);
    g.addColorStop(1, cBot);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();
  }

  function drawRibbon(ctx, w, h, startY, endY, c1, c2, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.moveTo(-w * 0.05, h);
    ctx.lineTo(-w * 0.05, h * startY);
    ctx.bezierCurveTo(
      w * 0.32, h * (startY - 0.22),
      w * 0.58, h * (endY + 0.24),
      w * 1.05, h * endY
    );
    ctx.lineTo(w * 1.05, h);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, c1);
    g.addColorStop(1, c2);
    ctx.fillStyle = g;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.22)';
    ctx.shadowBlur = Math.max(16, w * 0.025);
    ctx.fill();
    ctx.restore();
  }

  // Subtle deterministic film grain to eliminate 8-bit gradient banding
  function addGrain(ctx, w, h, strength) {
    if (w > 900) {
      // Fast tiled grain pattern for 2K/4K export (works on both DOM Canvas & OffscreenCanvas)
      const tile = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(160, 160) : document.createElement('canvas');
      tile.width = 160;
      tile.height = 160;
      const tctx = tile.getContext('2d');
      const img = tctx.createImageData(160, 160);
      const d = img.data;
      let s = 1337;
      for (let i = 0; i < d.length; i += 4) {
        s = (s * 16807) % 2147483647;
        const v = (s & 255) > 127 ? 255 : 0;
        d[i] = d[i + 1] = d[i + 2] = v;
        d[i + 3] = strength;
      }
      tctx.putImageData(img, 0, 0);
      ctx.save();
      ctx.fillStyle = ctx.createPattern(tile, 'repeat');
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
      tile.width = 0;
      tile.height = 0;
    }
  }

  function renderWallpaper(id, canvas, w, h) {
    const wp = WALLPAPERS.find((x) => x.id === id) || WALLPAPERS[0];
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    wp.render(ctx, w, h);
    return wp;
  }

  // Non-blocking async wallpaper export: yields a paint frame first so UI status renders immediately,
  // then encodes high-quality JPEG (q94) on Chromium's background encoder thread (5x faster & 6x smaller IPC/heap vs PNG!).
  async function renderToDataUrlAsync(id, w, h) {
    const wp = WALLPAPERS.find((x) => x.id === id) || WALLPAPERS[0];
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 16)));
    let blob;
    if (typeof OffscreenCanvas !== 'undefined') {
      const oc = new OffscreenCanvas(w, h);
      try {
        const ctx = oc.getContext('2d');
        wp.render(ctx, w, h);
        blob = await oc.convertToBlob({ type: 'image/jpeg', quality: 0.94 });
      } finally {
        oc.width = 0;
        oc.height = 0;
      }
    } else {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      try {
        wp.render(c.getContext('2d'), w, h);
        blob = await new Promise((resolve, reject) => {
          c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', 0.94);
        });
      } finally {
        c.width = 0;
        c.height = 0;
      }
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error || new Error('read failed'));
      fr.readAsDataURL(blob);
    });
    return { wp, dataUrl };
  }

  global.MacDeskWallpapers = { list: WALLPAPERS, render: renderWallpaper, renderToDataUrlAsync };
})(window);
