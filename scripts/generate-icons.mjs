import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

/**
 * Иконка сайта для поисковиков, закладок и домашнего экрана.
 *
 * Запускается руками после смены логотипа: node scripts/generate-icons.mjs
 *
 * Поисковик хранит одну картинку на сайт и темы человека не знает: чёрный знак без фона
 * в тёмном Яндексе исчезал, а Google подкладывал под него белый круг. Поэтому здесь белый
 * знак на своей тёмной плитке: на тёмной выдаче плитка почти сливается с фоном и видны
 * белые символы, на светлой знак стоит на тёмном. Смена чёрного и белого знака по теме
 * осталась во вкладке браузера, см. src/components/layout/tab-icon.tsx.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = (name) => path.join(root, "public", name);

/** Тёмный цвет самого логотипа. */
const TILE = "#1c1c1c";
const SIZE = 512;
/** Границы знака в координатах исходника: без полей вокруг него. */
const MARK = { width: 168.3, height: 129 };

const shapes = readFileSync(out("tab-icon-dark.svg"), "utf8")
  .replace(/^[\s\S]*?<svg[^>]*>/, "")
  .replace(/<\/svg>\s*$/, "")
  .trim();

/**
 * `share` — доля ширины под знак. Google обрезает иконку по кругу, вписанному в квадрат,
 * поэтому знак обязан поместиться в круг целиком: предел — около 0,9. Скругление плитки
 * лежит за этим кругом, и белого края по нему не появится.
 */
function tile({ share, radius }) {
  const scale = (SIZE * share) / MARK.width;
  const x = (SIZE - MARK.width * scale) / 2;
  const y = (SIZE - MARK.height * scale) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}" fill="none">
<rect width="${SIZE}" height="${SIZE}" rx="${radius}" fill="${TILE}"/>
<g transform="translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${scale.toFixed(4)})">
${shapes}
</g>
</svg>
`;
}

const png = (svg, size) =>
  sharp(Buffer.from(svg), { density: 288 })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();

/** ICO — это оглавление и готовые PNG подряд; ради него не нужен отдельный пакет. */
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [index, { size, data }] of images.entries()) {
    const at = 6 + 16 * index;
    header.writeUInt8(size, at);
    header.writeUInt8(size, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  }
  return Buffer.concat([header, ...images.map(({ data }) => data)]);
}

const regular = tile({ share: 0.72, radius: 112 });
/** В 16–32 точках лишние поля съедают сам знак, поэтому он крупнее. */
const small = tile({ share: 0.8, radius: 112 });

writeFileSync(out("favicon.svg"), regular);
// Прежние адреса иконки: роботы их помнят, а Яндекс обновляет её именно по файлу. Удалить
// их мало, на хостинге старые файлы остались бы навсегда.
writeFileSync(out("favicon_black.svg"), regular);
writeFileSync(out("favicon_white.svg"), regular);

writeFileSync(out("favicon-120.png"), await png(regular, 120));
// iOS скругляет сама, а прозрачные углы залила бы чёрным.
writeFileSync(
  out("apple-touch-icon.png"),
  await png(tile({ share: 0.66, radius: 0 }), 180),
);
writeFileSync(
  out("favicon.ico"),
  ico(
    await Promise.all(
      [16, 32, 48].map(async (size) => ({ size, data: await png(small, size) })),
    ),
  ),
);

console.log("generated public/favicon.* and public/apple-touch-icon.png");
