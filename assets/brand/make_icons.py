"""Derive Aulve's app icons from the source logo (assets/brand/aulve-logo.png).

Each icon is a rounded tile cropped around the mark, so the logo's own dark
background is kept. Run from the repository root after changing the logo:

    uv run --no-project --with pillow python assets/brand/make_icons.py

Pillow is used only by this script; it is not an app dependency.
"""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "assets/brand/aulve-logo.png"
CX, CY = (
    623,
    606,
)  # centre of the mark in the 1254 px source (bbox x 282..964, y 292..919)


def crop(src: Image.Image, side: int) -> Image.Image:
    h = side // 2
    return src.crop((CX - h, CY - h, CX + h, CY + h))


def tile(
    src: Image.Image,
    size: int,
    crop_side: int,
    inset: float = 0.0,
    radius: float = 0.2237,
) -> Image.Image:
    """Rounded square `size` px wide; `crop_side` source px around the mark; `inset` transparent margin."""
    ss = 4
    big = size * ss
    body = round(big * (1 - 2 * inset))
    art = crop(src, crop_side).resize((body, body), Image.LANCZOS)
    mask = Image.new("L", (body, body), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, body - 1, body - 1), radius=round(body * radius), fill=255
    )
    canvas = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    off = (big - body) // 2
    canvas.paste(art, (off, off), mask)
    return canvas.resize((size, size), Image.LANCZOS)


def main() -> None:
    src = Image.open(SOURCE).convert("RGB")
    build = ROOT / "apps/desktop/build"
    resources = ROOT / "apps/desktop/resources"
    renderer_assets = ROOT / "apps/desktop/src/renderer/src/assets"
    for d in (build, resources, renderer_assets):
        d.mkdir(parents=True, exist_ok=True)

    # macOS and Linux (electron-builder converts it): Apple grid, 824 of 1024 px.
    tile(src, 1024, 980, inset=100 / 1024).save(build / "icon.png", optimize=True)
    # Windows: the tile fills the canvas; tighter crop at small sizes keeps the mark legible.
    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = [tile(src, s, 820 if s <= 32 else 900, radius=0.18) for s in sizes]
    frames[-1].save(
        build / "icon.ico", sizes=[(s, s) for s in sizes], append_images=frames[:-1]
    )
    # Window icon at runtime (Windows taskbar in development, Linux).
    tile(src, 256, 900, radius=0.18).save(resources / "icon.png", optimize=True)
    # In-app mark and the README image.
    tile(src, 96, 860, radius=0.2).save(renderer_assets / "logo.png", optimize=True)
    tile(src, 256, 980, inset=16 / 256).save(
        ROOT / "assets/brand/aulve-icon-256.png", optimize=True
    )


if __name__ == "__main__":
    main()
