import iconv from 'iconv-lite';
import { detectTextEncoding } from '../src/parsers/txt/textEncoding.ts';

// Run with Node 22.18 or later. These short regression excerpts supplement
// the multilingual fixtures. Some informed tuning of the detector profiles.
// Counts are per encoded excerpt and accept labels with identical decoding.
// They do not estimate real-world accuracy or cover every browser text codec.
const samples = [
  [
    ['windows-1251', 'koi8-r', 'ibm866', 'iso-8859-5', 'x-mac-cyrillic', 'utf-16le', 'utf-16be'],
    'Человек подошёл к окну, отодвинул занавеску и долго глядел на снег. Где-то за домами уже звонили колокола.',
  ],
  [
    ['windows-1251', 'koi8-u', 'x-mac-cyrillic'],
    'Вулицею поволі їхав велосипедист. Він привітався із сусідкою, яка несла повне відро яблук.',
  ],
  [
    ['windows-1256', 'iso-8859-6'],
    'وجدت الرسالة فوق الطاولة وقرأت السطر الأول مرتين. وفي آخرها كتب أخي أنه سيأتي خلال أسبوع.',
  ],
  [['shift_jis', 'euc-jp'], '弟が台所で朝ご飯を作っている間、私は玄関の前で郵便を待っていました。'],
  [
    ['shift_jis', 'euc-jp'],
    'ホテルのロビーでコーヒーを注文した。スタッフはテーブルにカップを置いた。',
  ],
  [['gb18030', 'big5'], '白日依山盡，黃河入海流。欲窮千里目，更上一層樓。'],
  [['gb18030'], '火车过桥时，弟弟趴在窗边数岸上的灯。再过十分钟，我们就到外婆家了。'],
  [['big5'], '車子開到半山腰，我忽然想起沒有帶外套。朋友說山頂不冷，叫我安心。'],
  [
    ['windows-1252'],
    'Voilà bientôt vingt années que Rémi habite ce village, près des ruines d’une ancienne abbaye.',
  ],
  [
    ['windows-1252'],
    'El sábado por la mañana escuché una canción de mi niñez. Al principio no reconocí la melodía.',
  ],
  [
    ['windows-1252'],
    'Coração tranquilo, ela não quis sair tão cedo. Preferiu ficar só até o fim da reunião.',
  ],
  [
    ['windows-1250', 'iso-8859-2'],
    'Zamknęliśmy drzwi na klucz i poszliśmy wąską dróżką w stronę przystanku.',
  ],
  [
    ['windows-1250', 'iso-8859-2'],
    'Včelí úly stály v řadě u plotu. Děti je chvíli pozorovaly, než se rozběhly k louce.',
  ],
  [
    ['windows-1250', 'iso-8859-2'],
    'A folyó felszínén csillogott a fény. A juhász összeterelte a nyáját az erdő szélén.',
  ],
  [
    ['windows-1254'],
    'Köyün girişindeki dükkân açıktı. İçeri girip sıcak bir çay ve iki simit aldık.',
  ],
  [
    ['windows-1257', 'iso-8859-13'],
    'Senasis laikrodis sustojo vidurnaktį. Rytą meistras atėjo ir pakeitė mažą spyruoklę.',
  ],
  [
    ['windows-1253', 'iso-8859-7'],
    'Περπατούσαμε στην ακτή όταν είδαμε μια μικρή βάρκα να πλησιάζει αργά στο λιμάνι.',
  ],
  [
    ['windows-1255', 'iso-8859-8'],
    'אורי לקח את המפתח מהשולחן ויצא לחצר. אחרי רגע שמע את שכנתו קוראת לו מהחלון.',
  ],
  [['windows-874'], 'คุณแม่ทำข้าวต้มไว้ให้ทุกคนก่อนออกจากบ้าน พ่อบอกว่าเราจะไปเยี่ยมยายตอนบ่าย'],
  [
    ['euc-kr'],
    '친구가 창문을 열자 시원한 바람이 방 안으로 들어왔다. 우리는 음식을 나누어 먹으며 이야기를 했다.',
  ],
];

// Recorded using detectTextEncoding from 5794aff with jschardet 4.1.0.
// All other checked inputs decoded correctly with the previous detector.
const baselineMisses = new Map([
  ['1/x-mac-cyrillic', 'windows-1251'],
  ['2/x-mac-cyrillic', 'windows-1251'],
  ['13/iso-8859-2', 'windows-1250'],
]);

let tested = 0;
let baselineCorrect = 0;
let correct = 0;
for (const [index, [encodings, text]] of samples.entries()) {
  for (const encoding of encodings) {
    const codec = encoding === 'x-mac-cyrillic' ? 'maccyrillic' : encoding;
    const bytes = iconv.encode(text, codec);
    if (iconv.decode(bytes, codec) !== text) continue;

    const previous = baselineMisses.get(`${index + 1}/${encoding}`) ?? encoding;
    const detected = detectTextEncoding(bytes);
    const matchedBaseline = new TextDecoder(previous).decode(bytes) === text;
    const matched = new TextDecoder(detected).decode(bytes) === text;
    tested++;
    if (matchedBaseline) baselineCorrect++;
    if (matched) correct++;
    if (!matchedBaseline || !matched) {
      console.log(`Excerpt ${index + 1} (${encoding}): old ${previous}, current ${detected}`);
    }
  }
}
console.log(
  `Correct decoding: jschardet snapshot ${baselineCorrect}/${tested}, current ${correct}/${tested}`
);
