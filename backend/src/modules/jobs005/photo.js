const { createHash } = require("node:crypto");
const { InputError, PHOTO_LIMIT } = require("./validation");

function detectFormat(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

async function validatePhoto(file) {
  if (!file) return null;
  if (file.size > PHOTO_LIMIT) throw new InputError("Photo exceeds 5 MB", 413);
  const format = detectFormat(file.buffer);
  if (!format || file.mimetype !== `image/${format}`) throw new InputError("Invalid applicant photo");

  const sharp = require("sharp");
  try {
    const photo = sharp(file.buffer, { failOn: "warning", limitInputPixels: 16_000_000 });
    const metadata = await photo.metadata();
    if (metadata.format !== format || metadata.pages > 1) throw new InputError("Invalid applicant photo");
    // Auto-orient before resizing. Re-encoding with sharp's default strips EXIF and other metadata.
    const bytes = await photo.autoOrient().resize({
      width: 1200, height: 1200, fit: "inside", withoutEnlargement: true,
    }).flatten({ background: "#ffffff" }).jpeg({ quality: 84 }).toBuffer();
    return { bytes, fingerprint: createHash("sha256").update(file.buffer).digest() };
  } catch {
    throw new InputError("Invalid applicant photo");
  }
}

module.exports = { validatePhoto };
