"""Draws the extension icons (a record dot inside a ring on a dark tile). No dependencies."""
import struct, zlib, os

def png(size, ss=4):
    n = size * ss
    px = bytearray()
    r_tile, c = n * 0.22, n / 2
    for y in range(n):
        for x in range(n):
            # rounded-square tile
            dx, dy = max(abs(x + .5 - c) - (c - r_tile), 0), max(abs(y + .5 - c) - (c - r_tile), 0)
            inside = dx * dx + dy * dy <= r_tile * r_tile
            d = ((x + .5 - c) ** 2 + (y + .5 - c) ** 2) ** .5 / n
            if not inside: px += bytes((0, 0, 0, 0))
            elif d < 0.21: px += bytes((234, 67, 53, 255))          # record dot
            elif 0.30 < d < 0.375: px += bytes((255, 255, 255, 255))  # ring
            else: px += bytes((32, 36, 44, 255))
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    i = ((y * ss + sy) * n + x * ss + sx) * 4
                    a = px[i + 3]
                    acc[0] += px[i] * a; acc[1] += px[i + 1] * a; acc[2] += px[i + 2] * a; acc[3] += a
            a = acc[3]
            row += bytes((acc[0] // a, acc[1] // a, acc[2] // a, a // (ss * ss))) if a else bytes(4)
        rows.append(bytes(row))
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b""))

here = os.path.join(os.path.dirname(__file__), "..", "icons")
os.makedirs(here, exist_ok=True)
for s in (16, 32, 48, 128):
    open(os.path.join(here, f"icon{s}.png"), "wb").write(png(s))
print("icons written")
