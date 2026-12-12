import { performance } from "node:perf_hooks";
import { request, X11Wire } from "./x11-wire.js";

const SIZE = 48;
// Move the bitmap and its hotspot together to pad the shadow on every side.
const HOT = 12;

// Same rounded kite as the native viewer, in logical pixels.
function distance(x: number, y: number): number {
  let d = Infinity;
  let inside = false;
  let a = 6;
  let b = 19;
  for (const [p, q] of [[3, 3], [18, 11], [10, 13], [6, 19]] as const) {
    const dx = p - a;
    const dy = q - b;
    const u = x - a;
    const v = y - b;
    const t = Math.max(0, Math.min(1, (u * dx + v * dy) / (dx * dx + dy * dy)));
    d = Math.min(d, Math.hypot(u - t * dx, v - t * dy));
    if ((b > y) !== (q > y) && u < v * dx / dy) inside = !inside;
    a = p;
    b = q;
  }
  return (inside ? -d : d) - 3;
}

/** XRender uses premultiplied ARGB. The shadow and inset are both obsidian. */
function kitePixel(x: number, y: number): number {
  const d = distance(x, y);
  const edge = Math.min(1, Math.max(0, 0.5 - d));
  const marble = Math.min(edge, Math.max(0, d + 2.6));
  const shadow = 0.36 * Math.max(0, 1 - Math.max(0, distance(x, y - 4)) / 9) ** 2;
  const alpha = edge + (1 - edge) * shadow;
  const channel = (dark: number, light: number) => Math.round(dark * (alpha - marble) + light * marble);
  return ((Math.round(alpha * 255) << 24) | (channel(10, 233) << 16) |
    (channel(10, 230) << 8) | channel(11, 223)) >>> 0;
}

async function renderFormat(wire: X11Wire): Promise<{ opcode: number; format: number }> {
  const query = request(98, 16); // QueryExtension
  query.writeUInt16LE(6, 4);
  query.write("RENDER", 8);
  const extension = await wire.reply(query);
  const opcode = extension[9]!;
  if (!extension[8] || opcode < 128) throw new Error("XRender unavailable");
  const version = request(opcode, 12);
  version.writeUInt32LE(11, 8);
  await wire.reply(version);
  const formats = await wire.reply(request(opcode, 4, 1)); // QueryPictFormats
  const argb = Buffer.from([16, 0, 255, 0, 8, 0, 255, 0, 0, 0, 255, 0, 24, 0, 255, 0]);
  const end = Math.min(formats.length, 32 + formats.readUInt32LE(8) * 28);
  for (let off = 32; off + 28 <= end; off += 28) {
    if (formats[off + 4] === 1 && formats[off + 5] === 32 && formats.subarray(off + 8, off + 24).equals(argb)) {
      return { opcode, format: formats.readUInt32LE(off) };
    }
  }
  throw new Error("No ARGB32 cursor format");
}

function upload(wire: X11Wire, root: number, pixmap: number, msb: boolean): void {
  const create = request(53, 16, 32); // CreatePixmap
  create.writeUInt32LE(pixmap, 4);
  create.writeUInt32LE(root, 8);
  create.writeUInt16LE(SIZE, 12);
  create.writeUInt16LE(SIZE, 14);
  wire.send(create);
  const gc = request(55, 16); // CreateGC
  gc.writeUInt32LE(pixmap + 1, 4);
  gc.writeUInt32LE(pixmap, 8);
  wire.send(gc);
  wire.send(cursorImage(pixmap, msb));
}

export function cursorImage(pixmap: number, msb: boolean): Buffer {
  const image = request(72, 24 + SIZE * SIZE * 4, 2); // PutImage, ZPixmap
  image.writeUInt32LE(pixmap, 4);
  image.writeUInt32LE(pixmap + 1, 8);
  image.writeUInt16LE(SIZE, 12);
  image.writeUInt16LE(SIZE, 14);
  image[21] = 32;
  for (let i = 0; i < SIZE * SIZE; i++) {
    const pixel = kitePixel(i % SIZE - HOT + 1.5, Math.floor(i / SIZE) - HOT + 1.5);
    if (msb) image.writeUInt32BE(pixel, 24 + i * 4);
    else image.writeUInt32LE(pixel, 24 + i * 4);
  }
  return image;
}

/** Only called after Xvfb claims its reserved socket. No DISPLAY lookup,
 * client process, theme files or host settings. The root retains the cursor. */
export async function setRootCursor(socket: string, owned: () => boolean): Promise<void> {
  const wire = new X11Wire(socket, performance.now() + 1000, owned);
  try {
    const { root, base, mask, msb } = await wire.hello();
    if ((mask & 3) !== 3 || !base) throw new Error("Invalid X11 resource range");
    const { opcode, format } = await renderFormat(wire);
    upload(wire, root, base, msb);
    const picture = request(opcode, 20, 4); // RenderCreatePicture
    picture.writeUInt32LE(base + 2, 4);
    picture.writeUInt32LE(base, 8);
    picture.writeUInt32LE(format, 12);
    wire.send(picture);
    const cursor = request(opcode, 16, 27); // RenderCreateCursor
    cursor.writeUInt32LE(base + 3, 4);
    cursor.writeUInt32LE(base + 2, 8);
    cursor.writeUInt16LE(HOT, 12);
    cursor.writeUInt16LE(HOT, 14);
    wire.send(cursor);
    const set = request(2, 16); // ChangeWindowAttributes, CWCursor
    set.writeUInt32LE(root, 4);
    set.writeUInt32LE(1 << 14, 8);
    set.writeUInt32LE(base + 3, 12);
    wire.send(set);
    await wire.reply(request(43)); // Sync before disconnecting.
  } finally {
    wire.close();
  }
}
