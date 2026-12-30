import { CYRILLIC_PAIRS } from '../core/cyrillicLetterPairs.ts';

// Reuse the browser's decoding tables. These profiles only rank the decoded
// text, using script runs and familiar letter pairs to reject plausible mojibake.
function letterPairs(profile: string): Set<string> {
  return new Set(profile.trim().split(/\s+/));
}

const ARABIC_PAIRS = letterPairs(`
  ال لل له في من عا لي عل نا ان لا لم ما وا ون ين ها ير يل را با ات تا دا
  وط قا تر كر بر سا مر سر يا ني يد ام اب كو ست اس شا اد تو وق قد عم مح سي
  لح حل حا عب بد رف اف فا ري خل لخ خي جو مش وص ور لى هي دي لة تب أك كت بم
  مك كم كل فه هو نو نم مو نت عن نع عر رح حت تش شف قر رق صح حد دع عي يع كي
  مي لص سد رض ضا وأ أر فج تج جا ثر مث فل لف ثم حم عد شع غي يغ غا خد خط طي
  طا شب لب تى ته رة حة طة
`);
const GREEK_PAIRS = letterPairs(`
  αι οι ει ου ευ αυ γι ια ιο άλ άτ αρ ασ αν εν ον άν να ρα ας ες ης ος νη
  ση τη το τό τα τά τε τι τί τω τώ στ σπ σκ μπ ντ τσ ξα ξε χρ ού ήτ ρη ρι
  ρο ρώ αγ γα γε εγ ελ λα αλ λε λλ λη λο λυ δε δι δα δρ ικ ισ ίν ιν ερ ρε
  ρό όρ όν δο δό ωσ εκ κρ κα κε κι κό κο κλ αθ θε θα θυ θη πο πα πε πρ πτ
  υρ υν με μα μέ μο μι μη εσ σε σα συ φε φη φω βε βα βι βρ ρά χε χα χί χο
  ων ία εί αύ είν ώρ μυ
`);
const HEBREW_PAIRS = letterPairs(`
  של לה הל לו ול אל לא ום ון ים ות תו תי המ מה הם יד די יה הי אי ית ני ינ
  בע עב בי יב שי יש שמ מש מר רמ רי יר אר רא אח חא חי יח תם דר רד דו וד גד
  דג גן נג וב בו בכ כה הכ כל לכ כנ נכ נו ונ נה הנ על לע עו פו ופ פי יפ פת
  תפ צר רצ צו וצ צע עצ קו וק קר רק ור רו וש שו שה הש נד דנ וע אז יכ שב בש
  נצ צח חנ חת תח בא אב אמ מא את תא
`);
const THAI_PAIRS = letterPairs(`
  กา าร ใน ได จะ คน ขอ อง นเ เพ ทํ ว่ มา าน บ้ าย ช่ ิน เรี รา ไป ่า ละ แล
  ข้ ี่ ท่ ต้ อา อย วั นั ัก ัน ัง กั บก บค กร ขน หน ห้ ยั มื มู อื อุ อิ
  ใจ ใช ใส คุ คว คร คล งม งน งเ ตา ตร ต่ ตาม อ่ ด้ ส่ สา สุ สั สร หร หา พร
  ปร ประ ฟั ดว นว วน ชอ ่อ ้า ือ ีย เเ
`);
const COMMON_HAN = new Set(
  `
  的一是在不了有和人这這中大为為上个個国國我以要他时時来來用们們生到作地于於出就分对對成会會可主发發布年动
  動同工也能下过過子说說产產种種面而方后後多定行学學法所民得经經十之进進着著等部度家电電力里裡如水化高自二
  理起小物现实現實加量都两兩体體制机機当當使点點从從业業本去把性好应應开開它合还還因由其些然前外天政四日社
  义義事平形相全表间間样樣与與关關各重新线線内數数正心反你明看原又么麼利比或但质質气氣第向道命此变變条條只
  情结結解问問意建月公无無系很军軍次入最给給名受门門先通位少东東知值并並路长長己几幾口总總别別按世話话常海
  声聲车車光山書书头頭见見手真身走马馬风風友夜听聽边邊空眼城街雨春花树樹房衣食晚早回老遠远近河直笑坐喝茶觉
  覺红紅青黑白橋桥灣湾廣广紙纸龍龙
`.replace(/\s/g, '')
);

interface LegacyProfile {
  encodings: readonly string[];
  letter: RegExp;
  pairs?: ReadonlySet<string>;
  filenamePairs?: ReadonlySet<string>;
  commonLetters?: RegExp;
}

const CYRILLIC_PROFILE: LegacyProfile = {
  encodings: ['windows-1251', 'koi8-r', 'koi8-u', 'ibm866', 'iso-8859-5', 'x-mac-cyrillic'],
  letter: /[а-яёіїєґ]/u,
  pairs: CYRILLIC_PAIRS,
  filenamePairs: letterPairs('кн иг га пу ут ть ду юн вя ых ые оч чь чи ню ёж тю тс чк ша зы'),
};

const LEGACY_PROFILES: readonly LegacyProfile[] = [
  CYRILLIC_PROFILE,
  { encodings: ['windows-1256', 'iso-8859-6'], letter: /[ء-ي]/u, pairs: ARABIC_PAIRS },
  { encodings: ['windows-1253', 'iso-8859-7'], letter: /[άέήίόύώα-ω]/u, pairs: GREEK_PAIRS },
  {
    encodings: ['windows-1255', 'iso-8859-8'],
    letter: /[א-ת]/u,
    pairs: HEBREW_PAIRS,
    filenamePairs: letterPairs('הס ספ פר רפ לח חל כל לם'),
  },
  {
    encodings: ['windows-874'],
    letter: /[ก-๎]/u,
    pairs: THAI_PAIRS,
    filenamePairs: letterPairs('ภา าษ ษา าไ ไท ทย นท ทา าง ด้ ดว ดั งส สื อเ มื งา'),
    commonLetters: /[กขคงจฉชซดตถทนบ]/u,
  },
  { encodings: ['euc-kr'], letter: /[가-힣]/u },
];

const EAST_ASIAN_ENCODINGS = ['shift_jis', 'euc-jp', 'gb18030', 'big5'] as const;

const LATIN_PROFILES = [
  {
    encodings: ['windows-1252'],
    alphabet: /[àáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿœß]/u,
    distinctive: /[ðþ]/u,
    pairs: `
      añ ña ño ñé ñu aé éa ré vè êt hê én éd ér év ùt ôt sû ça çu eç aç
      ço çã ão ãe õe tè èr ès êc rê ôm ür üh üg fü üb äu äc äd är äl äs
      hä iö ör öh hö öc öf öß aß ße tü dü sü ís ác ág ál án ín úb ús ía
      ío éi ón
    `,
  },
  {
    encodings: ['windows-1250', 'iso-8859-2'],
    alphabet: /[ąćęłńóśźż]/u,
    pairs: `
      ać ić oć uć ał eł ił oł ół ył ła łe ło ły łu ią ną ją ąb ąc ąd ąk
      ąt ąż ęc ęd ęg ęk ęp ęs ęt ęż dę kę lę mę nę rę ię śc śl śm śn śr
      św źn aź ań eń oń ńc ńs oż aż eż óż ża że żn ży pó ój ów ól ór
    `,
  },
  {
    encodings: ['windows-1250', 'iso-8859-2'],
    alphabet: /[áčďéěíĺľňóôŕřšťúůýž]/u,
    pairs: `
      ně ěs ět ěl ěk ěř ěš tě dě pě bě vě mě ře ři ří řá tř př dř hř vř
      če čí či oč ač íč šl ší ši eš ův ům ůd ůs žá že ži ež
    `,
  },
  {
    encodings: ['windows-1250', 'iso-8859-2'],
    alphabet: /[áéíóöőúüű]/u,
    distinctive: /[őű]/u,
    pairs: 'és éh ék ég én él őr őt őn ős őd ől őz gő dő tő lő kő nő bő hő űr űs űz tű fű sz gy',
  },
  {
    encodings: ['windows-1254'],
    alphabet: /[âçğıîöşûü]/u,
    distinctive: /[ğış]/u,
    pairs: `
      ağ ğa ğı ğl ğm ğr eğ ğe ği uş üş aş ış iş eş şe şa şı şi şl şm şr
      şt rı ır ın dı tı kç çe ça çı ço çü üç iç aç ıç ün ür üz gö öy üs
    `,
  },
  {
    encodings: ['windows-1257', 'iso-8859-13'],
    alphabet: /[ąčęėįšųūž]/u,
    pairs: `
      aš eš iš nš ša še ši šu šv ač ča či ič ėm ės ėt ėd ėj dė tė vė lė
      mė nė nį įs įr įk ių aų ųj ųs šų ūt kū bū ūn ūd ža že ži žu ež
    `,
  },
  {
    encodings: ['windows-1257', 'iso-8859-13'],
    alphabet: /[āčēģīķļņšūž]/u,
    distinctive: /[āēīūģķļņ]/u,
    pairs: 'ān nā āj jā lā āk āl ēn ēk lē ēl ēm ēr īg īs īb īn ļa ļo ņe ņa ņš ķe ķi ģi ģē',
  },
].map((profile) => ({ ...profile, pairs: letterPairs(profile.pairs) }));

type LatinProfile = (typeof LATIN_PROFILES)[number];

function scoringText(text: string): string {
  const start = Math.max(0, text.search(/\P{ASCII}/u) - 1);
  const windowSize = 256;
  const windows = 8;
  if (text.length - start <= windowSize * windows) return text.slice(start);

  // Spread the scoring work across the decoded prefix, including what follows
  // an ASCII title page. Separate windows so no letter pair crosses a gap.
  const step = (text.length - start - windowSize) / (windows - 1);
  const excerpts = [];
  for (let i = 0; i < windows; i++) {
    const offset = start + Math.floor(i * step);
    excerpts.push(text.slice(offset, offset + windowSize));
  }
  return excerpts.join('\n');
}

function scoreScript(
  text: string,
  { letter, pairs, commonLetters }: LegacyProfile,
  extraPairs?: ReadonlySet<string>
): number {
  let score = 0;
  let previous = '';
  let adjacent = 0;
  for (const char of text.toLowerCase()) {
    if (letter.test(char)) {
      if (!extraPairs && commonLetters?.test(char)) score++;
      if (previous) {
        adjacent++;
        const pair = previous + char;
        score += pairs ? (pairs.has(pair) || extraPairs?.has(pair) ? 2 : -0.5) : 1.5;
      }
      previous = char;
    } else {
      if (char > '\x7f' && !/[\p{P}\p{Z}\p{N}\p{M}]/u.test(char)) score -= 2;
      previous = '';
    }
  }
  return adjacent >= 2 ? score : 0;
}

function scoreScriptFilename(text: string, profile: LegacyProfile): number {
  const score = scoreScript(text, profile, profile.filenamePairs);
  // Legacy mojibake commonly changes case inside words or puts Hebrew
  // end-of-word forms in the middle of a word.
  return /\p{Ll}\p{Lu}|[ךםןףץ][א-ת]/u.test(text) ? score - 6 : score;
}

const COMMON_FILENAME_HAN = new Set(
  '楼樓梦夢游遊记記語语小小說说傳传纪紀史詩诗話话文學学集年卷新古今世識识愛爱樂乐旅龍龙情漢汉實实夏秋冬'
);

function scoreEastAsianFilename(text: string, japanese: boolean): number {
  let commonHan = 0;
  for (const char of text) {
    if (COMMON_HAN.has(char) || COMMON_FILENAME_HAN.has(char)) commonHan++;
  }
  if (commonHan < 2 && !(japanese && /[\u3041-\u3096\u30a1-\u30fa]{2}/u.test(text))) return 0;
  return scoreEastAsian(text, japanese, COMMON_FILENAME_HAN);
}

function scoreEastAsian(text: string, japanese: boolean, extraHan?: ReadonlySet<string>): number {
  let score = 0;
  for (const char of text) {
    if (char <= '\x7f') continue;
    if (COMMON_HAN.has(char) || extraHan?.has(char)) score += 3;
    else if (/[\u4e00-\u9fff]/u.test(char)) score -= 0.5;
    else if (japanese && /[\u3041-\u3096]/u.test(char)) score += 4;
    else if (japanese && /[\u30a1-\u30fa\u30fc]/u.test(char)) score += 2;
    else if (/[\u3000\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f]/u.test(char)) score += 2;
    else if (!/[\p{P}\p{Z}\p{N}]/u.test(char)) score -= 3;
  }
  return score;
}

function scoreLatin(text: string, { alphabet, distinctive, pairs }: LatinProfile): number {
  let score = 0;
  let previous = '';
  for (const char of text.toLowerCase()) {
    if (pairs.has(previous + char)) score++;
    if (char > '\x7f') {
      if (distinctive?.test(char)) score += 2;
      else if (!alphabet.test(char) && !/[\p{P}\p{Z}]/u.test(char)) score -= 2;
    }
    previous = char;
  }
  return score;
}

const WESTERN_FILENAME_PAIRS = letterPairs(
  'fé té mé bé cé dé hé lé pé sé né ré ée ès èl èm nç ça çi ün üc ño ña'
);

function scoreLatinFilename(text: string, profile: LatinProfile): number {
  // Cyrillic bytes interpreted as Western text can form plausible pairs of
  // accented letters. Require an accented letter in a mixed Latin word.
  if (!/[a-z][^\p{ASCII}]|[^\p{ASCII}][a-z]/iu.test(text)) return 0;
  const score = scoreLatin(text, profile);
  if (!profile.encodings.includes('windows-1252')) return score * 3;
  let bonus = 0;
  let previous = '';
  for (const char of text.toLowerCase()) {
    if (WESTERN_FILENAME_PAIRS.has(previous + char)) bonus++;
    previous = char;
  }
  return (score + bonus) * 3;
}

type DecodeLegacySample = (encoding: string) => string | undefined;

function rankLegacyEncoding(decode: DecodeLegacySample, preferred?: string): string {
  const excerpts = new Map<string, string | undefined>();
  let best = preferred ?? 'windows-1252';
  let bestScore = 2;
  if (preferred) {
    const text = decode(preferred);
    excerpts.set(preferred, text);
    // Keep an established filename guess unless another interpretation has
    // at least one additional supported letter pair's worth of evidence.
    bestScore = Math.max(bestScore, scoreScriptFilename(text ?? '', CYRILLIC_PROFILE) + 2.5);
  }

  function consider(encoding: string, scoreText: (text: string) => number) {
    if (!excerpts.has(encoding)) {
      const decoded = decode(encoding);
      excerpts.set(encoding, preferred || decoded === undefined ? decoded : scoringText(decoded));
    }
    const text = excerpts.get(encoding);
    if (text === undefined) return;
    const score = scoreText(text);
    if (score > bestScore) {
      best = encoding;
      bestScore = score;
    }
  }

  // Windows-1258 encodes Vietnamese tone marks separately. Prefer this
  // interpretation only when marks follow vowels, not arbitrary high bytes.
  consider('windows-1258', (text) => {
    if (preferred && !/[a-z][ăâêôơưàáãèéìíòóõùúý]|[ăâêôơưàáãèéìíòóõùúý][a-z]/iu.test(text))
      return 0;
    const tones = text.match(/[aeiouyăâêôơư][\u0300\u0301\u0303\u0309\u0323]/giu)?.length ?? 0;
    return tones >= 2 ? tones * 4 : 0;
  });
  for (const profile of LATIN_PROFILES) {
    const score = preferred ? scoreLatinFilename : scoreLatin;
    for (const encoding of profile.encodings) consider(encoding, (text) => score(text, profile));
  }
  for (const profile of LEGACY_PROFILES) {
    const score = preferred ? scoreScriptFilename : scoreScript;
    for (const encoding of profile.encodings) consider(encoding, (text) => score(text, profile));
  }
  for (const encoding of EAST_ASIAN_ENCODINGS) {
    const japanese = encoding === 'euc-jp' || encoding === 'shift_jis';
    const score = preferred ? scoreEastAsianFilename : scoreEastAsian;
    consider(encoding, (text) => score(text, japanese));
  }
  return best;
}

export function detectLegacyEncoding(decode: DecodeLegacySample): string {
  return rankLegacyEncoding(decode);
}

export function detectLegacyFilenameEncoding(
  decode: DecodeLegacySample,
  preferred: 'ibm866' | 'windows-1251'
): string {
  return rankLegacyEncoding(decode, preferred);
}
