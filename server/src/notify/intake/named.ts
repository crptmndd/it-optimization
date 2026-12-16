import type { Person } from "./parse.js";

/**
 * Назвали ли человека в сообщении. Модель подсказывает исполнителя и тогда, когда о нём не
 * было ни слова: 16.12.2026 Камиль переслал голосовое без единого имени, и задача встала на
 * него самого. Запрет в запросе её не удерживает, поэтому граница в коде: исполнитель
 * остаётся, только если его имя, ник или «мне», «себе» есть в самих словах. Ошибиться здесь
 * дёшево в одну сторону: лишний раз спросить «кому поручить?» — одно нажатие, а чужая
 * задача на человеке — потерянная задача.
 */

/** Слова сообщения без подписей бота («Переслано от …»): имя в подписи — не поручение. */
export interface Said {
  /** Всё, что есть в сообщениях, вместе с пересланным и процитированным. */
  all: string;
  /** Только слова автора: «мне» в пересланном — это про другого человека. */
  own: string;
}

export function fold(value: string): string {
  return value.toLowerCase().replace(/ё/g, "е").trim();
}

/** Имя латиницей («Kamil», «Vadim») — теми же буквами, что в команде. */
const LATIN: Record<string, string> = Object.fromEntries(
  [..."abvgdeziyklmnoprstufh"].map((letter, index) => [
    letter,
    [..."абвгдезийклмнопрстуфх"][index]!,
  ]),
);

function wordsOf(text: string): string[] {
  return fold(text)
    .split(/[^\p{L}\p{N}_@]+/u)
    .filter(Boolean);
}

function cyrillic(word: string): string {
  return /^[a-z]+$/.test(word)
    ? [...word].map((letter) => LATIN[letter] ?? letter).join("")
    : word;
}

/** Падежные окончания имён, «ё» уже сложена в «е». */
const ENDING = /^(?:[аяуюеыиьй]|[оеи]м|[ое]й|[ое]ю)?$/;

function differsByOne(a: string, b: string): boolean {
  let different = 0;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) different += 1;
  }
  return different <= 1;
}

/**
 * Слово — это имя в любом падеже. Кроме точных форм проходят одна неверная буква («Комилю»:
 * так имена пишет расшифровка голоса) и уменьшительное с тем же началом («Вадик»).
 * Сравнение по окончаниям, а не по началу слова: иначе «его» сошло бы за Егора.
 */
function isFormOf(word: string, name: string): boolean {
  const base = name.replace(/[аяйьо]$/, "");
  if (base.length < 2) return word === name;
  const rest = word.slice(base.length);
  if (word.startsWith(base) && ENDING.test(rest)) return true;
  if (
    base.length >= 4 &&
    word.length >= base.length &&
    ENDING.test(rest) &&
    differsByOne(word.slice(0, base.length), base)
  ) {
    return true;
  }
  // «Павел» — «Павлу»: гласная выпадает.
  const short = base.replace(/[ео]([лцк])$/, "$1");
  if (short !== base && word.startsWith(short) && ENDING.test(word.slice(short.length))) {
    return true;
  }
  return (
    name.length >= 5 &&
    word.length >= 4 &&
    Math.abs(word.length - name.length) <= 3 &&
    word.startsWith(name.slice(0, Math.max(3, name.length - 2)))
  );
}

const SELF_WORDS = new Set([
  ...["я", "мне", "меня", "мной", "мною", "себе", "себя", "собой", "сам", "сама"],
  ...["возьму", "беру", "займусь", "сделаю"],
]);

/** Обороты, где «я» и «мне» — просто речь: «мне кажется», «я думаю», «у меня не открывается». */
const JUST_TALK =
  /(?<!\p{L})(?:у меня|мне (?:кажется|(?:не )?нравится|хочется|хотелось)|я (?:думаю|считаю|хочу|хотел\p{L}*|вижу|смотрю|смотрел\p{L}*|посмотрел\p{L}*|заметил\p{L}*))(?!\p{L})/gu;

function namesSelf(own: string): boolean {
  const text = fold(own).replace(/\s+/g, " ").replace(JUST_TALK, " ");
  return wordsOf(text).some((word) => SELF_WORDS.has(word));
}

export function isNamed(
  name: string,
  said: Said,
  context: { people: Person[]; author: string | null },
): boolean {
  if (name === context.author && namesSelf(said.own)) return true;
  const words = wordsOf(said.all);
  const handle = context.people.find((person) => person.name === name)?.handle;
  if (handle && words.some((word) => word.replace(/^@/, "") === fold(handle))) {
    return true;
  }
  // «Тимур Хакимов»: назвать могут по имени, по фамилии или полностью.
  const parts = fold(name)
    .split(/\s+/)
    .filter((part) => part.length >= 3);
  return words.map(cyrillic).some((word) => parts.some((part) => isFormOf(word, part)));
}
