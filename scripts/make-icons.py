"""Generate the application icons from vector-style drawing (run manually; output is committed)."""
from __future__ import annotations

import math
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SIZE = 1024
SCALE = 2
W = SIZE * SCALE


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def gradient(size: int, top_left: tuple[int, int, int], bottom_right: tuple[int, int, int], mid: tuple[int, int, int] | None = None) -> Image.Image:
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            if mid is None:
                c = tuple(int(round(lerp(top_left[i], bottom_right[i], t))) for i in range(3))
            elif t < 0.5:
                u = t / 0.5
                c = tuple(int(round(lerp(top_left[i], mid[i], u))) for i in range(3))
            else:
                u = (t - 0.5) / 0.5
                c = tuple(int(round(lerp(mid[i], bottom_right[i], u))) for i in range(3))
            px[x, y] = c
    return img


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def arc_arrow(draw: ImageDraw.ImageDraw, cx: float, cy: float, r: float, width: int,
              start_deg: float, end_deg: float, color: tuple[int, int, int, int]) -> None:
    """Draw a circular arc with a triangular arrow head at the end (clockwise degrees, screen coords)."""
    box = (cx - r, cy - r, cx + r, cy + r)
    draw.arc(box, start=start_deg, end=end_deg, fill=color, width=width)
    # arrow head at end_deg
    a = math.radians(end_deg)
    # tangent direction for increasing angle in screen coordinates
    tx, ty = -math.sin(a), math.cos(a)
    nx, ny = math.cos(a), math.sin(a)
    tip = (cx + (r + width * 0.15) * nx + tx * width * 1.15, cy + (r + width * 0.15) * ny + ty * width * 1.15)
    base_x, base_y = cx + r * nx, cy + r * ny
    half = width * 0.95
    p1 = (base_x - tx * half + nx * half, base_y - ty * half + ny * half)
    p2 = (base_x - tx * half - nx * half, base_y - ty * half - ny * half)
    draw.polygon([tip, p1, p2], fill=color)


def draw_sync_glyph(size: int, color: tuple[int, int, int, int], stroke_ratio: float = 0.105) -> Image.Image:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    cx = cy = size / 2
    r = size * 0.285
    width = int(size * stroke_ratio)
    arc_arrow(d, cx, cy, r, width, 205, 335, color)
    arc_arrow(d, cx, cy, r, width, 25, 155, color)
    # center dot representing the synced folder/device
    dot_r = size * 0.075
    d.ellipse((cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r), fill=color)
    return img


def main() -> None:
    assets = ROOT / "assets"
    build = ROOT / "build"
    assets.mkdir(exist_ok=True)
    build.mkdir(exist_ok=True)

    # Master app icon: rounded square, blue -> teal gradient, white sync arrows.
    bg = gradient(W, (37, 99, 235), (13, 148, 136), mid=(14, 165, 233)).convert("RGBA")
    mask = rounded_mask(W, int(W * 0.225))
    bg.putalpha(mask)
    # subtle inner highlight at top
    highlight = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    hd = ImageDraw.Draw(highlight)
    hd.ellipse((-W * 0.25, -W * 0.72, W * 1.25, W * 0.42), fill=(255, 255, 255, 34))
    highlight = highlight.filter(ImageFilter.GaussianBlur(W * 0.03))
    highlight.putalpha(Image.composite(highlight.getchannel("A"), Image.new("L", (W, W), 0), mask))
    bg = Image.alpha_composite(bg, highlight)

    # soft shadow under glyph
    shadow = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    glyph = draw_sync_glyph(W, (255, 255, 255, 255), stroke_ratio=0.105)
    sh = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    sh.paste((8, 30, 66, 95), (0, int(W * 0.022)), glyph.getchannel("A"))
    sh = sh.filter(ImageFilter.GaussianBlur(W * 0.018))
    sh.putalpha(Image.composite(sh.getchannel("A"), Image.new("L", (W, W), 0), mask))
    bg = Image.alpha_composite(bg, sh)
    bg = Image.alpha_composite(bg, glyph)

    master = bg.resize((SIZE, SIZE), Image.LANCZOS)
    master.save(assets / "icon.png")

    # Windows tray icon (colored, small).
    tray = master.resize((64, 64), Image.LANCZOS)
    tray.save(assets / "tray.png")

    # macOS menu bar template icon: pure black glyph with alpha, 32px (@2x ready via 64px file).
    tpl = draw_sync_glyph(144, (0, 0, 0, 255), stroke_ratio=0.12).resize((18, 18), Image.LANCZOS)
    tpl2 = draw_sync_glyph(144, (0, 0, 0, 255), stroke_ratio=0.12).resize((36, 36), Image.LANCZOS)
    tpl.save(assets / "trayTemplate.png")
    tpl2.save(assets / "trayTemplate@2x.png")

    # Windows .ico with multiple sizes.
    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    ico_base = master.resize((256, 256), Image.LANCZOS)
    ico_base.save(build / "icon.ico", sizes=[(s, s) for s in ico_sizes])

    # macOS .icns with all standard representations.
    icns_sizes = [16, 32, 64, 128, 256, 512, 1024]
    frames = [master.resize((s, s), Image.LANCZOS) for s in icns_sizes]
    frames[-1].save(build / "icon.icns", format="ICNS", append_images=frames[:-1])
    print("icons written:", assets, build)


if __name__ == "__main__":
    main()
