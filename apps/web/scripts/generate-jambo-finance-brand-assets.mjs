import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { info } from "node:console";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
// Reuse Next's installed image encoder; this maintenance command adds no package.
const sharp = createRequire(require.resolve("next/package.json"))("sharp");
const webDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const crop = { left: 462, top: 432, width: 188, height: 210 };
const logoHeight = 48;
const logoWidth = crop.width * logoHeight / crop.height;
const iconSizes = [16, 32, 48];
const { values } = parseArgs({
  options: {
    light: { type: "string" },
    dark: { type: "string" },
    receipt: { type: "string" },
    "archive-directory": { type: "string" },
  },
});

if (!values.light || !values.dark) {
  throw new Error("Provide --light and --dark paths to the owner-supplied SVG originals.");
}

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const receipt = { sources: [], assets: [], verification: [], encoder: sharp.versions };
const pngFrames = { light: [], dark: [] };

async function saveAsset(relativePath, bytes, details) {
  const absolutePath = join(webDirectory, "public", relativePath);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, bytes);
  receipt.assets.push({ path: `apps/web/public/${relativePath}`, bytes: bytes.length, sha256: hash(bytes), ...details });
}

function renderSvg(paths, { square = false, backing, cornerRadius = 24, adaptive = false } = {}) {
  const dimensions = square ? 'width="234" height="234" viewBox="439 420 234 234"' : `width="${adaptive ? logoWidth : crop.width}" height="${adaptive ? logoHeight : crop.height}" viewBox="462 432 188 210"`;
  const style = adaptive ? "<style>.jambo-finance-logo-body{fill:#4B0082}@media(prefers-color-scheme:dark){.jambo-finance-logo-body{fill:#FFFFFF}}</style>" : "";
  const tile = backing ? `<rect x="439" y="420" width="234" height="234" rx="${cornerRadius}" fill="${backing}"/>` : "";
  const artwork = paths.map(({ fill, d }, index) => `<path ${adaptive && index === 1 ? 'class="jambo-finance-logo-body"' : `fill="${fill}"`} d="${d}"/>`).join("");
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${dimensions}>${style}${tile}${artwork}</svg>\n`);
}

function getInkBounds({ data, info }) {
  let left = info.width;
  let top = info.height;
  let right = -1;
  let bottom = -1;
  let transparentPixels = 0;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      if (data[(y * info.width + x) * 4 + 3] === 0) {
        transparentPixels += 1;
      } else {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
  }
  assert(right >= left && bottom >= top, "Rasterized logo must contain visible ink.");
  return { left, top, right, bottom, transparentPixels };
}

// ICO supports PNG payloads. Directory entries select the appropriate native size.
function encodeIco(frames) {
  const directory = Buffer.alloc(6 + 16 * frames.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(frames.length, 4);
  let offset = directory.length;
  frames.forEach(({ size, bytes }, index) => {
    const entry = 6 + index * 16;
    directory[entry] = size;
    directory[entry + 1] = size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(bytes.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += bytes.length;
  });
  return Buffer.concat([directory, ...frames.map(({ bytes }) => bytes)]);
}

for (const theme of ["light", "dark"]) {
  const sourcePath = resolve(values[theme]);
  const original = await readFile(sourcePath);
  const svgSource = original.toString("utf8");
  // These two visible paths identify this official Illustrator revision. Hidden
  // historical layers are excluded; path geometry and paint remain untouched.
  const paths = [...svgSource.matchAll(/<path\s+class="([^"]+)"\s+d="([^"]+)"\s*\/>/g)]
    .filter(([, , d]) => d.startsWith("M518.3,433.3") || d.startsWith("M649.9,435.8"))
    .map(([, className, d]) => ({
      fill: svgSource.match(new RegExp(`\\.${className}\\{fill:(#[A-Fa-f0-9]+);\\}`))?.[1],
      d: d.replace(/\s+/g, " "),
    }));
  assert.deepEqual(paths.map(({ fill }) => fill), ["#CDB8FF", theme === "light" ? "#4B0082" : "#FFFFFF"]);
  const logo = renderSvg(paths);
  const backing = theme === "light" ? "#FFF8EB" : "#4B0082";
  const icon = renderSvg(paths, { square: true, backing });
  const originalCrop = await sharp(original).ensureAlpha().extract(crop).raw().toBuffer();
  const logoRaster = await sharp(logo).ensureAlpha().raw().toBuffer();
  assert(originalCrop.equals(logoRaster), `${theme} trimmed SVG must exactly preserve decoded RGBA.`);
  receipt.sources.push({ theme, path: sourcePath, bytes: original.length, sha256: hash(original), colors: paths.map(({ fill }) => fill), visiblePaths: paths });
  receipt.verification.push({ theme, check: "native decoded RGBA crop equality", passed: true, crop, rgbaSha256: hash(originalCrop) });
  await saveAsset(`icons/jambo-finance-favicon-${theme}.svg`, icon, { theme, width: 234, height: 234, backing, cornerRadius: 24, transparentCorners: true, viewBox: "439 420 234 234", verticalSafePadding: 12 });

  for (const size of [...iconSizes, ...(theme === "light" ? [180] : [])]) {
    const isAppleIcon = size === 180;
    const rasterSource = isAppleIcon ? renderSvg(paths, { square: true, backing, cornerRadius: 0 }) : icon;
    const png = await sharp(rasterSource).resize(size, size).png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
    const decoded = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(decoded.info.width, size);
    assert.equal(decoded.info.height, size);
    const markOnly = await sharp(renderSvg(paths, { square: true })).resize(size, size).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const bounds = getInkBounds(markOnly);
    assert(Math.abs(bounds.left + bounds.right - (size - 1)) <= 1, "Icon ink must be horizontally centered.");
    assert(Math.abs(bounds.top + bounds.bottom - (size - 1)) <= 1, "Icon ink must be vertically centered.");
    const backingRgba = [...backing.slice(1).match(/../g).map((value) => Number.parseInt(value, 16)), 255];
    assert.deepEqual([...decoded.data.subarray(Math.floor(size / 2) * 4, Math.floor(size / 2) * 4 + 4)], backingRgba);
    assert(isAppleIcon ? getInkBounds(decoded).transparentPixels === 0 : decoded.data[3] < 255, "Tile corner treatment must match the selected output.");
    if (isAppleIcon || size === 32) {
      const name = isAppleIcon ? "icons/jambo-finance-apple-touch-icon.png" : `icons/jambo-finance-favicon-${theme}-32.png`;
      await saveAsset(name, png, { theme, width: size, height: size, backing, transparentCorners: !isAppleIcon, inkBounds: bounds });
    }
    receipt.verification.push({ theme, size, check: "raster dimensions, approved backing, corner alpha and artwork centering", passed: true, ...bounds });
    if (!isAppleIcon) pngFrames[theme].push({ size, bytes: png });
  }
}

assert.deepEqual(receipt.sources[0].visiblePaths.map(({ d }) => d), receipt.sources[1].visiblePaths.map(({ d }) => d));
const adaptiveLogo = renderSvg(receipt.sources[0].visiblePaths, { adaptive: true });
const adaptiveRaster = await sharp(adaptiveLogo, { density: crop.height / logoHeight * 72 }).ensureAlpha().raw().toBuffer();
assert.equal(hash(adaptiveRaster), receipt.verification[0].rgbaSha256, "Adaptive logo's default rendering must preserve the exact light artwork.");
const adaptiveMetadata = await sharp(adaptiveLogo).metadata();
assert.equal(adaptiveMetadata.width, 43);
assert.equal(adaptiveMetadata.height, 48);
receipt.verification.push({ check: "matching light/dark source geometry and exact adaptive default RGBA", passed: true, proofDensity: 315, proofWidth: 188, proofHeight: 210, roundedIntrinsicWidth: adaptiveMetadata.width, roundedIntrinsicHeight: adaptiveMetadata.height, runtimeDarkSelection: "Requires browser integration verification against parent color-scheme." });
await saveAsset("brand/jambo-finance-logo.svg", adaptiveLogo, { theme: "adaptive", width: logoWidth, height: logoHeight, drawingBounds: crop, transparent: true, viewBox: "462 432 188 210", colors: ["#CDB8FF", "#4B0082", "#FFFFFF"] });
for (const theme of ["light", "dark"]) {
  const ico = encodeIco(pngFrames[theme]);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), iconSizes.length);
  for (const [index, { size, bytes }] of pngFrames[theme].entries()) {
    const entry = 6 + index * 16;
    assert.equal(ico[entry], size);
    assert.equal(ico[entry + 1], size);
    assert.equal(ico.readUInt16LE(entry + 6), 32);
    const frame = ico.subarray(ico.readUInt32LE(entry + 12), ico.readUInt32LE(entry + 12) + ico.readUInt32LE(entry + 8));
    assert(frame.equals(bytes), "ICO directory must reference the matching lossless PNG payload.");
    const decoded = await sharp(frame).metadata();
    assert.equal(decoded.width, size);
    assert.equal(decoded.height, size);
    receipt.verification.push({ check: "ICO frame directory and decoded PNG payload", theme, size, passed: true });
  }
  await saveAsset(theme === "light" ? "favicon.ico" : "icons/jambo-finance-favicon-dark.ico", ico, { theme, format: "ICO with PNG frames", frames: iconSizes, backing: theme === "light" ? "#FFF8EB" : "#4B0082", transparentCorners: true });
}

if (values["archive-directory"]) {
  const archiveDirectory = resolve(values["archive-directory"]);
  await mkdir(archiveDirectory, { recursive: true });
  for (const source of receipt.sources) {
    const target = join(archiveDirectory, `jambo-finance-official-logo-${source.theme}-original.svg`);
    await writeFile(target, await readFile(source.path));
    assert.equal(hash(await readFile(target)), source.sha256);
    source.archivePath = target;
    const croppedPath = join(archiveDirectory, `jambo-finance-logo-${source.theme}.svg`);
    await writeFile(croppedPath, renderSvg(source.visiblePaths));
    source.croppedReferencePath = croppedPath;
  }
  await writeFile(join(archiveDirectory, "provenance.json"), `${JSON.stringify({ suppliedBy: "Project owner", suppliedOn: "2026-10-14", selection: "Official light/dark artwork unchanged; transparent adaptive homepage logo and approved ivory/indigo favicon backings.", sources: receipt.sources }, null, 2)}\n`);
}
if (values.receipt) {
  const receiptPath = resolve(values.receipt);
  await mkdir(dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, `${JSON.stringify({ status: "PASS", reviewedOn: "2026-10-14", generator: "apps/web/scripts/generate-jambo-finance-brand-assets.mjs", ...receipt }, null, 2)}\n`);
}
info(`Generated ${receipt.assets.length} official brand assets; ${receipt.verification.length} verification groups passed.`);
