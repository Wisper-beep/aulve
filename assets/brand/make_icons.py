"""Derive Aulve's app icons from the source logo (assets/brand/aulve-logo.png).

The source is the mark on a transparent background (1254 px). Pixels with alpha
of 2 or less are left-overs of the cut-out and are cleared; every icon is the
mark centred on a transparent square. Run from the repository root after
changing the logo:

    uv run --no-project --with pillow python assets/brand/make_icons.py

Pillow is used only by this script; it is not an app dependency.
"""

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "assets/brand/aulve-logo.png"


def load() -> Image.Image:
    """The mark, cropped to its opaque part, with near-invisible dust removed."""
    src = Image.open(SOURCE).convert("RGBA")
    r, g, b, a = src.split()
    a = a.point(lambda v: 0 if v <= 2 else v)
    clean = Image.merge("RGBA", (r, g, b, a))
    box = a.point(lambda v: 255 if v > 128 else 0).getbbox()
    if box is None:
        raise SystemExit(f"{SOURCE} has no opaque pixels")
    return clean.crop(box)


def icon(mark: Image.Image, size: int, fill: float) -> Image.Image:
    """`size` px transparent square; the mark's longer side takes `fill` of it, centred."""
    ss = 4
    big = size * ss
    scale = big * fill / max(mark.size)
    art = mark.resize(
        (round(mark.width * scale), round(mark.height * scale)), Image.LANCZOS
    )
    canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    canvas.alpha_composite(art, ((big - art.width) // 2, (big - art.height) // 2))
    return canvas.resize((size, size), Image.LANCZOS)


def main() -> None:
    mark = load()
    build = ROOT / "apps/desktop/build"
    resources = ROOT / "apps/desktop/resources"
    renderer_assets = ROOT / "apps/desktop/src/renderer/src/assets"
    for d in (build, resources, renderer_assets):
        d.mkdir(parents=True, exist_ok=True)

    # macOS and Linux (electron-builder converts it): Apple grid, 824 of 1024 px.
    icon(mark, 1024, 824 / 1024).save(build / "icon.png", optimize=True)
    # Windows: larger at small sizes so the mark stays legible in the taskbar.
    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = [icon(mark, s, 1.0 if s <= 32 else 0.94) for s in sizes]
    frames[-1].save(
        build / "icon.ico", sizes=[(s, s) for s in sizes], append_images=frames[:-1]
    )
    # Window icon at runtime (Windows taskbar in development, Linux).
    icon(mark, 256, 0.94).save(resources / "icon.png", optimize=True)
    # In-app mark and the README image.
    icon(mark, 128, 1.0).save(renderer_assets / "logo.png", optimize=True)
    icon(mark, 256, 0.88).save(ROOT / "assets/brand/aulve-icon-256.png", optimize=True)


if __name__ == "__main__":
    main()
