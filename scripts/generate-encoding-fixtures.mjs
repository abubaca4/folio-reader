import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

const russian =
  'Вечером над рекой поднимался туман. Путешественники зажгли фонарь и вернулись к старому мосту. На другом берегу их уже ждали друзья. Как хорошо, что вы пришли!\n\n';
const japanese =
  '夕方、川の上に霧が立ちこめました。旅人たちはランタンを灯して、古い橋へ戻りました。向こう岸ではもう友だちが待っていました。\n\n';
const simplified =
  '傍晚，河面上渐渐升起了雾。旅行者们点亮灯笼，沿着小路走回那座古老的桥。朋友早已在对岸等他们，还带来了热茶和面包。\n\n';
const traditional =
  '傍晚，河面上漸漸升起了霧。旅行者們點亮燈籠，沿著小路走回那座古老的橋。朋友早已在對岸等他們，還帶來了熱茶和麵包。\n\n';
const arabic =
  'عند المساء ارتفع الضباب فوق النهر، فأشعل المسافرون مصباحا وعادوا إلى الجسر القديم. كان أصدقاؤهم ينتظرون على الضفة الأخرى ومعهم الشاي والخبز.\n\n';
const unicode = `Folio Reader — café 🌉\n\n${russian}${japanese}${simplified}${traditional}${arabic}`;

const fixtures = [
  { name: 'utf-8', encoding: 'utf-8', text: unicode },
  { name: 'utf-8-bom', encoding: 'utf-8', text: unicode, addBOM: true },
  { name: 'utf-16le-bom', encoding: 'utf-16le', text: unicode, addBOM: true },
  { name: 'utf-16be-bom', encoding: 'utf-16be', text: unicode, addBOM: true },
  { name: 'utf-16le', encoding: 'utf-16le', text: unicode },
  { name: 'utf-16be', encoding: 'utf-16be', text: unicode },
  { name: 'windows-1251', encoding: 'windows-1251', text: russian },
  { name: 'koi8-r', encoding: 'koi8-r', text: russian },
  { name: 'shift_jis', encoding: 'shift_jis', text: japanese },
  { name: 'euc-jp', encoding: 'euc-jp', text: japanese },
  { name: 'gb18030', encoding: 'gb18030', text: simplified },
  { name: 'big5', encoding: 'big5', text: traditional },
  { name: 'windows-1256', encoding: 'windows-1256', text: arabic },
  { name: 'iso-8859-6', encoding: 'iso-8859-6', text: arabic },
];

const output = fileURLToPath(new URL('../test-books/encodings/', import.meta.url));
await mkdir(output, { recursive: true });
for (const { name, encoding, text, addBOM } of fixtures) {
  const bytes = iconv.encode(text, encoding, { addBOM });
  if (iconv.decode(bytes, encoding) !== text) {
    throw new Error(`Fixture ${name} contains text outside ${encoding}`);
  }
  await writeFile(join(output, `${name}.txt`), bytes);
}
