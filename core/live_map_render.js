import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

const WIDTH = 1024;
const HEIGHT = 534;
const MARGIN = 14;
const NO_CLAIM = [111, 125, 142];
const DISPUTED = [250, 198, 83];
const OCEAN = [17, 31, 48];
const GRID = [30, 48, 68];
const BORDER = [41, 57, 75];

const features = JSON.parse(readFileSync(new URL("../assets/world-countries.json", import.meta.url), "utf8"));
export const countries = new Map(features.map(([code, name, short]) => [code, { name, short }]));
const names = new Map(features.flatMap(([code, name, short]) =>
  [[name.toLowerCase(), code], [short.toLowerCase(), code]],
));
const flagColors = new Map();

export function countryForNation(nation) {
  const name = names.get(nation.name.toLowerCase());
  const tag = nation.tag.toUpperCase();
  return name ?? (countries.has(tag) ? tag : null);
}

function project([lon, lat]) {
  return [
    MARGIN + (lon + 18000) / 36000 * (WIDTH - MARGIN * 2),
    MARGIN + (9000 - lat) / 18000 * (HEIGHT - MARGIN * 2),
  ];
}

const geography = features.map(([code, , , polygons]) => [
  code, polygons.map((rings) => rings.map((ring) => ring.map(project))),
]);

export function nationColor(id) {
  if (flagColors.has(id)) return flagColors.get(id);
  const hue = (id * 0.618033988749895) % 1;
  const lightness = 0.52 + (id % 4) * 0.06;
  const saturation = 0.62 + (id % 3) * 0.09;
  const amplitude = saturation * Math.min(lightness, 1 - lightness);
  const color = [0, 8, 4].map((offset) => {
    const value = (offset + hue * 12) % 12;
    return Math.round(255 * (lightness - amplitude * Math.max(-1, Math.min(value - 3, 9 - value, 1))));
  });
  flagColors.set(id, color);
  return color;
}

export function nationHex(id) {
  return "#" + Buffer.from(nationColor(id)).toString("hex").toUpperCase();
}

function putPixel(data, x, y, color) {
  const offset = y * (WIDTH * 3 + 1) + x * 3 + 1;
  data[offset] = color[0];
  data[offset + 1] = color[1];
  data[offset + 2] = color[2];
}

function paintPolygon(data, rings, color, status) {
  const crossings = Array.from({ length: HEIGHT }, () => []);
  for (const ring of rings) {
    for (let index = 1; index < ring.length; index++) {
      let [x1, y1] = ring[index - 1];
      let [x2, y2] = ring[index];
      if (y1 > y2) [x1, y1, x2, y2] = [x2, y2, x1, y1];
      for (let y = Math.ceil(y1); y < y2; y++) {
        crossings[y].push(x1 + (y - y1) * (x2 - x1) / (y2 - y1));
      }
    }
  }
  const stripes = status === "disputed" ? DISPUTED : color.map((component) => Math.floor(component * 0.63));
  for (const [y, row] of crossings.entries()) {
    if (!row.length) continue;
    row.sort((a, b) => a - b);
    for (let index = 0; index + 1 < row.length; index += 2) {
      const start = Math.ceil(row[index]);
      const end = Math.floor(row[index + 1]);
      for (let x = start; x <= end; x++) {
        const stripe = status === "occupied" && (x + y) % 8 < 3 ||
          status === "disputed" && ((x + y) % 8 < 3 || Math.abs(x - y) % 8 < 2);
        const edge = x === start || x === end;
        putPixel(data, x, y, stripe ? stripes : edge && end - start > 1 ? BORDER : color);
      }
    }
  }
}

function chunk(kind, body) {
  const type = Buffer.from(kind);
  const data = Buffer.concat([type, body]);
  const bytes = Buffer.alloc(12 + body.length);
  bytes.writeUInt32BE(body.length);
  data.copy(bytes, 4);
  bytes.writeUInt32BE(crc32(data), bytes.length - 4);
  return bytes;
}

export function renderMap(territories) {
  const data = Buffer.alloc(HEIGHT * (WIDTH * 3 + 1));
  const lineX = new Set();
  const lineY = new Set();
  for (let coordinate = -150; coordinate <= 150; coordinate += 30) {
    const [x, y] = project([coordinate * 100, coordinate * 100]);
    lineX.add(Math.round(x));
    lineY.add(Math.round(y));
  }
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const inside = x >= MARGIN && x <= WIDTH - MARGIN && y >= MARGIN && y <= HEIGHT - MARGIN;
      putPixel(data, x, y, inside && (lineY.has(y) || lineX.has(x)) ? GRID : OCEAN);
    }
  }
  for (const [code, polygons] of geography) {
    const { controller, owner, status } = territories[code] ?? {};
    const nation = controller ?? owner;
    const color = nation ? nationColor(nation) : NO_CLAIM;
    for (const rings of polygons) paintPolygon(data, rings, color, status);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(data)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
