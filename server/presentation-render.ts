// Runs in a separate process so PDF rasterization never blocks streaming or the remote.
import { PDFiumLibrary } from '@hyzyla/pdfium';
import sharp from 'sharp';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function render(dir: string, kind: string) {
  sharp.concurrency(1);
  sharp.cache(false);
  const source = await readFile(path.join(dir, 'source'));
  async function save(page: number, image: ReturnType<typeof sharp>) {
    const full = await image.rotate().flatten({ background: 'white' })
      .resize(1920, 1080, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 93 }).toBuffer();
    await writeFile(path.join(dir, page + '.jpg'), full);
    for (const quality of [82, 60, 38]) {
      const small = await sharp(full).resize({ width: 960, withoutEnlargement: true }).jpeg({ quality }).toBuffer();
      if (small.length > 300000) continue;
      await writeFile(path.join(dir, page + '-preview.jpg'), small);
      return;
    }
    throw new Error('Preview too large');
  }
  if (kind === 'image') {
    const image = sharp(source, { limitInputPixels: 50_000_000 });
    if (!['jpeg', 'png'].includes((await image.metadata()).format ?? '')) throw new Error('Invalid image');
    await save(1, image);
    return 1;
  }
  const library = await PDFiumLibrary.init();
  const doc = await library.loadDocument(source);
  const count = doc.getPageCount();
  if (!count || count > 300) throw new Error('Invalid page count');
  for (let i = 0; i < count; i++) {
    const page = doc.getPage(i);
    const { originalWidth: w, originalHeight: h } = page.getOriginalSize();
    const scale = Math.min(1920 / w, 1080 / h);
    if (!(scale > 0 && scale < 100 && w > 0 && h > 0)) throw new Error('Invalid page size');
    const { data, width, height } = await page.render({ scale, colorSpace: 'RGBA' });
    await save(i + 1, sharp(data, { raw: { width, height, channels: 4 } }));
    page.close();
  }
  doc.destroy();
  library.destroy();
  return count;
}

void render(process.argv[2], process.argv[3]).then(count => process.send?.(count)).catch(() => {
  process.exitCode = 1;
});
