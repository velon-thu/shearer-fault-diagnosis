"""Rebuild tablet artwork with python3 tools/shearer/build-layers.py (Playwright Chromium + Pillow)."""
import base64
import io
import json
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

here = Path(__file__).resolve().parent
tablet = here.parents[1] / "apps/tablet"
output = tablet / "src/components/shearer-art"
output.mkdir(exist_ok=True)
reference = (tablet / "public/shearer/reference.png").read_bytes()
drawing = (here / "layers.svg").read_text().replace(
    "../../apps/tablet/public/shearer/reference.png",
    "data:image/png;base64," + base64.b64encode(reference).decode("ascii"),
)
origins = {}
with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    page = browser.new_page(device_scale_factor=1)
    for layer in ("body", "drum-rim", "arm-shell", "covers"):
        svg = drawing.replace("</svg>", f'<use xlink:href="#{layer}"/></svg>')
        png = page.evaluate("""async svg => {
            const url = URL.createObjectURL(new Blob([svg], {type: 'image/svg+xml'}));
            const img = new Image();
            img.src = url;
            await img.decode();
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d').drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            return canvas.toDataURL('image/png').split(',')[1];
        }""", svg)
        image = Image.open(io.BytesIO(base64.b64decode(png)))
        bounds = image.getchannel("A").getbbox()
        origins[layer] = {"x": bounds[0], "y": bounds[1]}
        image.crop(bounds).save(output / f"{layer}.webp", lossless=True, method=6)
    browser.close()
(output / "origins.json").write_text(json.dumps(origins, indent=2) + "\n")
