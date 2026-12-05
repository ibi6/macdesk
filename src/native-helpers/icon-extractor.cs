using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace MacDeskIcons
{
    internal static class Program
    {
        [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IShellItemImageFactory
        {
            [PreserveSig]
            int GetImage(SIZE size, int flags, out IntPtr phbm);
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SIZE
        {
            public int cx;
            public int cy;
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        private static extern void SHCreateItemFromParsingName(
            [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
            IntPtr pbc,
            [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
            [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr hObject);

        private static byte[] _argbBuf;
        private static byte[] _normBuf;

        private static byte[] EnsureBuffer(ref byte[] buf, int needed)
        {
            if (buf == null || buf.Length < needed) buf = new byte[needed];
            return buf;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            // Usage: macdesk-icons.exe <inListFile> <outTsvFile> <outDir> [extractSize] [outSize]
            // Input format (UTF-8 lines): id\tpath
            // Output format (UTF-8 lines): id\tpngPath\tappName
            if (args.Length < 3) return 1;
            string inFile = args[0];
            string outFile = args[1];
            string outDir = args[2];
            int size = args.Length >= 4 ? int.Parse(args[3]) : 256;
            int outSize = args.Length >= 5 ? int.Parse(args[4]) : size;

            Directory.CreateDirectory(outDir);
            string[] lines = File.ReadAllLines(inFile, Encoding.UTF8);
            var sb = new StringBuilder(lines.Length * 96);

            foreach (string raw in lines)
            {
                if (string.IsNullOrWhiteSpace(raw)) continue;
                int tab = raw.IndexOf('\t');
                if (tab <= 0) continue;
                string id = raw.Substring(0, tab);
                string target = raw.Substring(tab + 1).Trim();
                string pngOut = "";
                string appName = "";

                try
                {
                    string png = Path.Combine(outDir, id + ".png");
                    SaveIcon(target, png, size, outSize);
                    if (File.Exists(png)) pngOut = png;
                }
                catch { }

                try
                {
                    if (!target.StartsWith("shell:", StringComparison.OrdinalIgnoreCase) && File.Exists(target))
                    {
                        FileVersionInfo vi = FileVersionInfo.GetVersionInfo(target);
                        if (!string.IsNullOrWhiteSpace(vi.FileDescription)) appName = vi.FileDescription.Trim();
                        else if (!string.IsNullOrWhiteSpace(vi.ProductName)) appName = vi.ProductName.Trim();
                        appName = appName.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ');
                    }
                }
                catch { }

                sb.Append(id).Append('\t').Append(pngOut).Append('\t').Append(appName).Append('\n');
            }

            File.WriteAllText(outFile, sb.ToString(), new UTF8Encoding(false));
            return 0;
        }

        private static void SaveIcon(string path, string outFile, int size, int outSize)
        {
            IShellItemImageFactory factory;
            SHCreateItemFromParsingName(path, IntPtr.Zero, typeof(IShellItemImageFactory).GUID, out factory);
            SIZE s;
            s.cx = size;
            s.cy = size;
            IntPtr hbm;
            int hr = factory.GetImage(s, 0x4, out hbm); // SIIGBF_ICONONLY
            if (hr != 0 || hbm == IntPtr.Zero) hr = factory.GetImage(s, 0x0, out hbm);
            if (hr != 0 || hbm == IntPtr.Zero)
            {
                Marshal.ReleaseComObject(factory);
                throw new Exception("GetImage failed: " + hr);
            }
            try
            {
                using (Bitmap bmp = ToArgbBitmap(hbm))
                using (Bitmap normalized = NormalizeIcon(bmp))
                {
                    if (outSize > 0 && (normalized.Width > outSize || normalized.Height > outSize))
                    {
                        using (Bitmap scaled = DownsampleIcon(normalized, outSize))
                        {
                            scaled.Save(outFile, ImageFormat.Png);
                        }
                    }
                    else
                    {
                        normalized.Save(outFile, ImageFormat.Png);
                    }
                }
            }
            finally
            {
                DeleteObject(hbm);
                Marshal.ReleaseComObject(factory);
            }
        }

        private static Bitmap DownsampleIcon(Bitmap src, int maxDim)
        {
            int sw = Math.Max(1, src.Width);
            int sh = Math.Max(1, src.Height);
            int dw, dh;
            if (sw >= sh)
            {
                dw = maxDim;
                dh = Math.Max(1, (int)Math.Round((double)sh * maxDim / sw));
            }
            else
            {
                dh = maxDim;
                dw = Math.Max(1, (int)Math.Round((double)sw * maxDim / sh));
            }
            Bitmap dst = new Bitmap(dw, dh, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(dst))
            {
                g.CompositingMode = CompositingMode.SourceCopy;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(src, new Rectangle(0, 0, dw, dh), new Rectangle(0, 0, sw, sh), GraphicsUnit.Pixel);
            }
            return dst;
        }

        private static Bitmap ToArgbBitmap(IntPtr hbm)
        {
            Bitmap src = Image.FromHbitmap(hbm);
            try
            {
                if (Image.GetPixelFormatSize(src.PixelFormat) < 32) return new Bitmap(src);
                Rectangle r = new Rectangle(0, 0, src.Width, src.Height);
                BitmapData bd = src.LockBits(r, ImageLockMode.ReadOnly, src.PixelFormat);
                try
                {
                    bool anyAlpha = false;
                    int bytes = Math.Abs(bd.Stride) * bd.Height;
                    byte[] raw = EnsureBuffer(ref _argbBuf, bytes);
                    IntPtr start = bd.Stride < 0
                        ? new IntPtr(bd.Scan0.ToInt64() + (long)bd.Stride * (bd.Height - 1))
                        : bd.Scan0;
                    Marshal.Copy(start, raw, 0, bytes);
                    for (int i = 3; i < bytes; i += 4)
                    {
                        if (raw[i] != 0) { anyAlpha = true; break; }
                    }
                    if (!anyAlpha) return new Bitmap(src);
                    using (Bitmap view = new Bitmap(bd.Width, bd.Height, bd.Stride, PixelFormat.Format32bppPArgb, bd.Scan0))
                    {
                        Bitmap dst = new Bitmap(bd.Width, bd.Height, PixelFormat.Format32bppArgb);
                        using (Graphics g = Graphics.FromImage(dst))
                        {
                            g.CompositingMode = CompositingMode.SourceCopy;
                            g.DrawImage(view, new Rectangle(0, 0, bd.Width, bd.Height));
                        }
                        return dst;
                    }
                }
                finally { src.UnlockBits(bd); }
            }
            finally { src.Dispose(); }
        }

        // 1) Crops tiny icons centered on a 256px canvas so they fill the dock slot cleanly.
        // 2) Normalizes full-bleed square UWP tiles (Calculator, Settings, etc.) to match macOS ~86% squircle proportion.
        private static Bitmap NormalizeIcon(Bitmap b)
        {
            int bw = b.Width, bh = b.Height;
            BitmapData d = b.LockBits(new Rectangle(0, 0, bw, bh), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            int stride = Math.Abs(d.Stride);
            int bytes = stride * bh;
            byte[] px = EnsureBuffer(ref _normBuf, bytes);
            try
            {
                IntPtr start = d.Stride < 0
                    ? new IntPtr(d.Scan0.ToInt64() + (long)d.Stride * (bh - 1))
                    : d.Scan0;
                Marshal.Copy(start, px, 0, bytes);
            }
            finally
            {
                b.UnlockBits(d);
            }

            int minX = bw, minY = bh, maxX = -1, maxY = -1;
            for (int y = 0; y < bh; y++)
            {
                int row = y * stride;
                for (int x = 0; x < bw; x++)
                {
                    if (px[row + x * 4 + 3] > 10)
                    {
                        if (x < minX) minX = x;
                        if (y < minY) minY = y;
                        if (x > maxX) maxX = x;
                        if (y > maxY) maxY = y;
                    }
                }
            }
            if (maxX < 0) return new Bitmap(b);

            // Detect Windows 10 Shell hollow 256px wireframe box drawn around tiny 16px/32px legacy Win32 icons:
            // outer 10px border has faint gray lines while the interior ring [12..26] is nearly empty (>95% transparent).
            bool strippedWireframe = false;
            if (bw >= 128 && bh >= 128 && (maxX - minX + 1) >= bw * 0.85 && (maxY - minY + 1) >= bh * 0.85)
            {
                int ringTotal = 0, ringOpaque = 0;
                for (int y = 12; y < bh - 12; y++)
                {
                    int row = y * stride;
                    for (int x = 12; x < bw - 12; x++)
                    {
                        bool inRing = (x < 28 || x >= bw - 28 || y < 28 || y >= bh - 28);
                        if (!inRing) continue;
                        ringTotal++;
                        if (px[row + x * 4 + 3] > 28) ringOpaque++;
                    }
                }
                if (ringTotal > 0 && ringOpaque < ringTotal * 0.04)
                {
                    int iminX = bw, iminY = bh, imaxX = -1, imaxY = -1;
                    for (int y = 16; y < bh - 16; y++)
                    {
                        int row = y * stride;
                        for (int x = 16; x < bw - 16; x++)
                        {
                            if (px[row + x * 4 + 3] > 18)
                            {
                                if (x < iminX) iminX = x;
                                if (y < iminY) iminY = y;
                                if (x > imaxX) imaxX = x;
                                if (y > imaxY) imaxY = y;
                            }
                        }
                    }
                    if (imaxX >= iminX && (imaxX - iminX + 1) <= bw * 0.62 && (imaxY - iminY + 1) <= bh * 0.62)
                    {
                        minX = iminX; minY = iminY; maxX = imaxX; maxY = imaxY;
                        strippedWireframe = true;
                    }
                }
            }

            int w = maxX - minX + 1;
            int h = maxY - minY + 1;
            int side = Math.Max(w, h);

            // Detect full-bleed solid square tiles (opaque near all 4 corners, like UWP Calculator/Settings)
            bool cornerOpaque = !strippedWireframe &&
                AlphaAt(px, stride, minX + 2, minY + 2, bw, bh) > 200 &&
                AlphaAt(px, stride, maxX - 2, minY + 2, bw, bh) > 200 &&
                AlphaAt(px, stride, minX + 2, maxY - 2, bw, bh) > 200 &&
                AlphaAt(px, stride, maxX - 2, maxY - 2, bw, bh) > 200;

            if (cornerOpaque && w >= bw * 0.85 && h >= bh * 0.85)
            {
                // Inset full-bleed square tile to 86% with smooth macOS squircle corners
                Bitmap o = new Bitmap(bw, bh, PixelFormat.Format32bppArgb);
                using (Graphics g = Graphics.FromImage(o))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    float pad = bw * 0.07f;
                    RectangleF dst = new RectangleF(pad, pad, bw - pad * 2f, bh - pad * 2f);
                    float rad = dst.Width * 0.225f;
                    using (GraphicsPath clip = RoundedRect(dst, rad))
                    {
                        g.SetClip(clip);
                        g.DrawImage(b, dst, new RectangleF(minX, minY, w, h), GraphicsUnit.Pixel);
                    }
                }
                return o;
            }

            // Very tiny legacy icon (e.g. 16px-52px Win32 shortcut) -> wrap cleanly inside a glossy macOS squircle badge!
            if (strippedWireframe || side <= 56)
            {
                Bitmap o = new Bitmap(bw, bh, PixelFormat.Format32bppArgb);
                using (Graphics g = Graphics.FromImage(o))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;

                    float pad = bw * 0.07f;
                    RectangleF tile = new RectangleF(pad, pad, bw - pad * 2f, bh - pad * 2f);
                    float rad = tile.Width * 0.225f;
                    using (GraphicsPath path = RoundedRect(tile, rad))
                    using (LinearGradientBrush bg = new LinearGradientBrush(
                        tile, Color.FromArgb(248, 250, 254), Color.FromArgb(224, 230, 240), LinearGradientMode.Vertical))
                    using (Pen rim = new Pen(Color.FromArgb(95, 255, 255, 255), 2.5f))
                    {
                        g.FillPath(bg, path);
                        g.DrawPath(rim, path);
                    }

                    // Scale tiny glyph cleanly to ~58% of the squircle tile (crisp & well-proportioned, never pixelated)
                    float maxGlyph = tile.Width * (side <= 24 ? 0.50f : 0.62f);
                    float scale = Math.Min(maxGlyph / Math.Max(1, w), maxGlyph / Math.Max(1, h));
                    float dw = w * scale;
                    float dh = h * scale;
                    float dx = (bw - dw) / 2f;
                    float dy = (bh - dh) / 2f;
                    g.DrawImage(b, new RectangleF(dx, dy, dw, dh), new RectangleF(minX, minY, w, h), GraphicsUnit.Pixel);
                }
                return o;
            }

            // Medium icon centered inside huge canvas -> trim & rescale cleanly
            if (side < bw * 0.65)
            {
                int pad = (int)(side * 0.10);
                int cropSide = side + pad * 2;
                int cx = minX + w / 2;
                int cy = minY + h / 2;
                Bitmap o = new Bitmap(cropSide, cropSide, PixelFormat.Format32bppArgb);
                using (Graphics g = Graphics.FromImage(o))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(b, new Rectangle(0, 0, cropSide, cropSide),
                        new Rectangle(cx - cropSide / 2, cy - cropSide / 2, cropSide, cropSide), GraphicsUnit.Pixel);
                }
                return o;
            }

            return new Bitmap(b);
        }

        private static byte AlphaAt(byte[] px, int stride, int x, int y, int w, int h)
        {
            if (x < 0) x = 0; if (x >= w) x = w - 1;
            if (y < 0) y = 0; if (y >= h) y = h - 1;
            return px[y * stride + x * 4 + 3];
        }

        private static GraphicsPath RoundedRect(RectangleF r, float radius)
        {
            float d = radius * 2f;
            GraphicsPath path = new GraphicsPath();
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }
}
