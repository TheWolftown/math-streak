import sys
from PIL import Image, ImageDraw, ImageFont
def make(size, path):
    img = Image.new("RGB", (size, size), (22, 19, 15))
    d = ImageDraw.Draw(img)
    s = size
    # flame shape: layered ellipses + triangle
    def flame(scale, color, dy=0):
        w, h = s*0.46*scale, s*0.62*scale
        cx, by = s/2, s*0.80 + dy
        d.ellipse([cx-w/2, by-w, cx+w/2, by], fill=color)
        d.polygon([(cx-w/2+s*0.01, by-w/2), (cx+w/2-s*0.01, by-w/2), (cx+w*0.12, by-h)], fill=color)
    flame(1.0, (255, 106, 26))
    flame(0.62, (255, 182, 72), dy=-s*0.005)
    try:
        f = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSerif-BoldItalic.ttf", int(s*0.22))
    except Exception:
        f = ImageFont.load_default()
    d.text((s/2, s*0.66), "∑", font=f, fill=(34, 20, 8), anchor="mm")
    img.save(path)
for n in (180, 192, 512):
    make(n, f"{sys.argv[1]}/icon-{n}.png")
