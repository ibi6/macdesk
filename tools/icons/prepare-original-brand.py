"""Prepare the unchanged official PNG for the existing premultiplied GPU upload path."""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
image = Image.open(ROOT / 'assets/macdesk.png').convert('RGBA')
image = image.resize((128, 128), Image.Resampling.LANCZOS)
pixels = bytearray()
source = image.tobytes()
for offset in range(0, len(source), 4):
    r, g, b, a = source[offset:offset + 4]
    pixels.extend(((b * a + 127) // 255, (g * a + 127) // 255, (r * a + 127) // 255, a))
assert len(pixels) == 128 * 128 * 4
assert all(max(pixels[i:i + 3]) <= pixels[i + 3] for i in range(0, len(pixels), 4))
target = ROOT / 'assets/branding/macdesk-original-128.bgra'
target.write_bytes(pixels)
print('Prepared original brand:', len(pixels), 'premultiplied BGRA bytes')
