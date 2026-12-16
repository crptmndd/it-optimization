import { env } from "../env.js";
import { shareAudio } from "./audio-share.js";

/**
 * Тонкая обёртка над HTTP API Replicate, как и над Bot API: нужен ровно один вызов —
 * запустить модель и дождаться ответа. Пакет `replicate` ради этого не нужен.
 *
 * Модели открытые: разбор делает языковая модель по имени (официальные модели Replicate
 * вызываются без версии), голос — Whisper по версии. Закрытые модели вроде Claude или GPT
 * не годятся: их владельцы не обслуживают компании из ряда стран, и посредник этого не
 * меняет.
 */

const API = "https://api.replicate.com/v1";

type Status = "starting" | "processing" | "succeeded" | "failed" | "canceled" | "aborted";

interface Prediction {
  id: string;
  status: Status;
  output?: unknown;
  error?: unknown;
  urls?: { get?: string };
  created_at?: string;
  started_at?: string;
  metrics?: { predict_time?: number };
}

interface ModelLog {
  warn: (obj: unknown, msg: string) => void;
}

/** Куда писать о долгих ответах модели: по ним видно, тормозит ли разбор сообщений. */
let modelLog: ModelLog | null = null;
export function setModelLog(log: ModelLog): void {
  modelLog = log;
}

/**
 * Дольше этого ответ модели попадает в журнал вместе с разбивкой: сколько предсказание
 * ждало в очереди Replicate и сколько считалось. Очередь — это холодный старт или нехватка
 * мощностей у Replicate, счёт — длина ответа и скорость самой модели.
 */
const SLOW_MODEL_MS = 4_000;

export class ReplicateError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "ReplicateError";
  }

  /**
   * Ключ отозван, кончились деньги или модель сняли: повтор не поможет, нужен человек с
   * доступом к Replicate или к `server/.env`.
   */
  get needsOwner(): boolean {
    return [401, 402, 403].includes(this.code) || this.modelGone;
  }

  /**
   * Модели больше нет на Replicate: 404, 410 или 422 «This deployment is currently
   * disabled… has been deprecated» (или «discontinued by its provider»). Так в ноябре 2026
   * сняли Qwen3 235B, а через две недели Kimi K2.6, DeepSeek V3 и V3.1, и каждое сообщение
   * ставилось без разбора. Такую модель `complete` пропускает и берёт следующую.
   */
  get modelGone(): boolean {
    return (
      this.code === 404 ||
      this.code === 410 ||
      (this.code === 422 &&
        /deprecat|disabled|discontinued|no longer available/i.test(this.message))
    );
  }

  /**
   * Сбой по дороге (0 — соединение или недочитанный ответ) или у самого Replicate: вторая
   * попытка почти всегда проходит. Истёкшее ожидание (408) сюда не входит: повтор удвоил
   * бы и без того долгое ожидание.
   */
  get transient(): boolean {
    return this.code === 0 || this.code === 429 || this.code >= 500;
  }
}

function isFinal(status: Status): boolean {
  return status !== "starting" && status !== "processing";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Свой таймаут обязателен, как и у телеграма: у fetch в Node его нет. Повторяется только
 * сбой соединения — ответ сервера, даже ошибочный, значит, что запрос дошёл, и повтор
 * запустил бы модель второй раз.
 */
async function call(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (cause) {
      if (attempt >= 3) {
        throw new ReplicateError(0, `Replicate недоступен: ${String(cause)}`);
      }
      await sleep(attempt * 1000);
    }
  }
}

async function readPrediction(response: Response): Promise<Prediction> {
  const body = (await response.json().catch(() => null)) as
    (Prediction & { detail?: string; title?: string }) | null;
  // Соединение оборвалось посреди ответа: запрос дошёл, но что вернулось — неизвестно.
  if (response.ok && !body) {
    throw new ReplicateError(0, "ответ Replicate не дочитался");
  }
  if (!response.ok || !body) {
    throw new ReplicateError(
      response.status,
      body?.detail ?? body?.title ?? `Replicate вернул ${response.status}`,
    );
  }
  return body;
}

/**
 * Официальная модель по имени «владелец/имя» или любая другая по версии. `name` у версии —
 * только для журнала: по хэшу не понять, какая модель отвечала долго.
 */
export type Target = { model: string } | { version: string; name?: string };

/**
 * Запуск и ожидание результата. Сначала держим запрос открытым (`Prefer: wait`): короткий
 * разбор возвращается в том же ответе. Не успела — опрашиваем раз в секунду. `Cancel-After`
 * снимает зависшее предсказание на стороне Replicate: иначе оно тикало бы за наш счёт и
 * после того, как мы перестали ждать.
 *
 * Сбой по дороге (обрыв, 429, 5xx) даёт повторные попытки целиком — `attempts` всего, с
 * паузой перед каждой: две мгновенные попытки подряд обычно ловят одну и ту же заминку
 * Replicate. Повтор идёт без `Prefer: wait`, обычным запуском с опросом: 502 на голосовое
 * в ноябре 2026 пришёл именно на синхронное ожидание. Если оборвался ответ на запуск,
 * первое предсказание доработает впустую: это доли цента, а человек иначе получил бы «не
 * получилось» на ровном месте.
 */
export async function runPrediction(
  target: Target,
  input: Record<string, unknown>,
  deadlineMs: number,
  attempts = 2,
): Promise<unknown> {
  const started = Date.now();
  const timing: Timing = {};
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await runOnce(target, input, deadlineMs, timing, attempt === 1);
      } catch (cause) {
        if (
          !(cause instanceof ReplicateError) ||
          !cause.transient ||
          attempt >= attempts
        ) {
          throw cause;
        }
        await sleep(RETRY_PAUSE_MS[attempt - 1] ?? 4000);
      }
    }
  } finally {
    const ms = Date.now() - started;
    if (ms > SLOW_MODEL_MS) {
      modelLog?.warn(
        {
          model: "model" in target ? target.model : (target.name ?? target.version),
          ms,
          ...timing,
        },
        "модель отвечала долго",
      );
    }
  }
}

/** Разбивка предсказания: сколько ждало в очереди Replicate и сколько считалось. */
interface Timing {
  queueMs?: number;
  predictMs?: number;
}
function readTiming(prediction: Prediction, timing: Timing): void {
  const created = prediction.created_at ? Date.parse(prediction.created_at) : NaN;
  const begun = prediction.started_at ? Date.parse(prediction.started_at) : NaN;
  const predict = prediction.metrics?.predict_time;
  if (Number.isFinite(begun - created)) timing.queueMs = begun - created;
  if (typeof predict === "number") timing.predictMs = Math.round(predict * 1000);
}

/** Пауза перед второй и третьей попыткой. */
const RETRY_PAUSE_MS = [1500, 4000];

async function runOnce(
  target: Target,
  input: Record<string, unknown>,
  deadlineMs: number,
  timing: Timing,
  /** Держать ли запрос открытым до ответа (`Prefer: wait`), или запустить и опрашивать. */
  sync: boolean,
): Promise<unknown> {
  const token = env.REPLICATE_API_TOKEN;
  if (!token) throw new Error("REPLICATE_API_TOKEN не задан");

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  const deadline = Date.now() + deadlineMs;
  const seconds = Math.ceil(deadlineMs / 1000);

  const [url, body] =
    "model" in target
      ? [`${API}/models/${target.model}/predictions`, { input }]
      : [`${API}/predictions`, { version: target.version, input }];

  let prediction = await readPrediction(
    await call(
      url,
      {
        method: "POST",
        headers: {
          ...headers,
          ...(sync && { Prefer: `wait=${Math.min(seconds, 30)}` }),
          "Cancel-After": `${seconds}s`,
        },
        body: JSON.stringify(body),
      },
      45_000,
    ),
  );

  while (!isFinal(prediction.status)) {
    if (Date.now() > deadline) {
      throw new ReplicateError(408, "модель не ответила вовремя");
    }
    await sleep(1000);
    prediction = await readPrediction(
      await call(
        prediction.urls?.get ?? `${API}/predictions/${prediction.id}`,
        { headers },
        15_000,
      ),
    );
  }

  readTiming(prediction, timing);
  if (prediction.status !== "succeeded") {
    throw new ReplicateError(
      500,
      `предсказание ${prediction.status}: ${String(prediction.error)}`,
    );
  }
  return prediction.output;
}

/**
 * Модели на случай, если все из `REPLICATE_LLM_MODEL` сняли. Всегда стоят последними: тогда
 * устаревшее значение в `.env` не роняет разбор, а только пишет в журнал, что его пора
 * сменить. Их две, и от разных владельцев, потому что одной оказалось мало: в ноябре 2026
 * Replicate за две недели сняла Qwen3 235B, а затем Kimi K2.6 (её стоявшую здесь одну),
 * DeepSeek V3 и V3.1. Qwen 3.7 Plus — основная, Llama 3 70B — запасная: она крутится на
 * железе самой Replicate, а не у владельца модели, и «снята поставщиком» её не касается.
 * Обе проверены на настоящем промпте разбора 27.11.2026.
 */
export const DEFAULT_LLM_MODELS = ["qwen/qwen3-7-plus", "meta/meta-llama-3-70b-instruct"];

/** Модели по порядку: из окружения через запятую, и последними — модели из кода. */
export function llmModels(setting = env.REPLICATE_LLM_MODEL): string[] {
  const listed = setting
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  return [...new Set([...listed, ...DEFAULT_LLM_MODELS])];
}

/**
 * Снятые модели — до перезапуска API. Их не пробуют первыми, чтобы не тратить на отказ
 * каждый запрос, но и не выбрасывают: если снятыми окажутся все, честная ошибка лучше
 * пустоты.
 */
const gone = new Set<string>();

/**
 * Ответ языковой модели. Такие модели отдают поток кусков текста, а по HTTP он приходит
 * массивом строк. Температура низкая: нужен разбор, а не сочинение, и одинаковое сообщение
 * должно давать одинаковую задачу.
 *
 * Моделей может быть несколько. Снятая (`modelGone`) или упавшая на стороне Replicate
 * (5xx, обрыв) уступает место следующей. Отказ по ключу или деньгам (401–403) общий для
 * всех моделей, и пробовать дальше незачем. Истёкшее ожидание (408) тоже не передаётся
 * дальше: ещё минута на другой модели — это человек, который две минуты смотрит на
 * «Разбираю…».
 */
export async function complete(prompt: string, maxTokens: number): Promise<string> {
  const models = llmModels();
  const order = [
    ...models.filter((model) => !gone.has(model)),
    ...models.filter((model) => gone.has(model)),
  ];
  let failure: unknown;
  for (const [index, model] of order.entries()) {
    try {
      const output = await runPrediction(
        { model },
        { prompt, max_tokens: maxTokens, temperature: 0.1 },
        60_000,
      );
      return Array.isArray(output) ? output.join("") : String(output ?? "");
    } catch (cause) {
      failure = cause;
      const last = index === order.length - 1;
      if (!(cause instanceof ReplicateError) || last) break;
      if (cause.modelGone) {
        gone.add(model);
        modelLog?.warn(
          { model, reason: cause.message.slice(0, 200) },
          "модель снята с Replicate, беру следующую — поправьте REPLICATE_LLM_MODEL",
        );
        continue;
      }
      if (!cause.transient) break;
      modelLog?.warn(
        { model, reason: cause.message.slice(0, 200) },
        "модель не ответила, беру следующую",
      );
    }
  }
  throw failure;
}

/**
 * Голос в текст. Язык задан, а не определяется сам: на коротком сообщении автоопределение
 * путает русский с украинским и болгарским. `hint` — словарь команды, проекты и имена
 * (`speechHint`): Whisper пишет слова так, как увидел их в подсказке.
 *
 * Файл Replicate забирает по ссылке с нашего API (`shareAudio`): большие запросы с VPS к
 * Replicate застревают. Без публичного адреса, то есть локально, он уходит в теле запроса
 * (data URI); Replicate советует так передавать файлы до 1 МБ, это около 6 минут речи.
 *
 * Основная модель — WhisperX (`victor-upmeet/whisperx`, `REPLICATE_WHISPERX_VERSION`): тот
 * же Whisper large-v3, но с поиском по пучку, а не жадным выбором слова, с отсечением
 * тишины и, главное, с подсказкой. Её выбрали 27.11.2026 сравнением четырёх моделей на
 * одних и тех же голосовых с шумом и телефонным звуком: без словаря жаргон выходил
 * «диплоем», «кометом» и «КРМ» у всех, а со словарём WhisperX ошибалась реже всех, в том
 * числе на полутораминутной записи (6 % слов против 9–12 %), и отвечала за 3–6 с.
 * `openai/whisper` на той же записи думал 23 с и вписал фразу, которой не было, а сборка
 * на turbo дописала в конце «Субтитры создавал DimaTorzok».
 *
 * Тёплой WhisperX бывает не всегда: на проверке она дважды просыпалась 9 и 29 с. Поэтому
 * если за `HEDGE_MS` ответа нет, параллельно запускается быстрая сборка
 * (`vaibhavs10/incredibly-fast-whisper`, `REPLICATE_WHISPER_FAST_VERSION`), и берётся тот
 * ответ, что придёт первым. Подсказок быстрая не принимает, зато почти всегда тёплая и
 * отвечает за 1–3 с. Последней остаётся `openai/whisper` (`REPLICATE_WHISPER_VERSION`):
 * до неё доходит, только если не ответили обе.
 *
 * Дальше по цепочке ведут сбой у Replicate, снятая модель, истёкшее ожидание, отвергнутый
 * запрос (400, 413, 422: у следующей модели другие поля и другой сервер) и пустой ответ
 * WhisperX (отсечение тишины могло съесть тихую речь). Отказ по ключу или деньгам
 * (401–403) не ведёт: у следующей модели было бы то же самое.
 */
export async function transcribe(
  audio: Buffer,
  mime: string,
  hint: string,
): Promise<string> {
  const link = shareAudio(audio, mime);
  const source = link?.url ?? `data:${mime};base64,${audio.toString("base64")}`;
  try {
    return dropHallucinations(await recognize(source, hint));
  } finally {
    link?.release();
  }
}

/** Гонка моделей; `source` — ссылка на аудио или data URI. */
async function recognize(source: string, hint: string): Promise<string> {
  const precise = whisperxVersion();
  if (!precise) return transcribeBackup(source, hint);

  const first = runWhisperX(precise, source, hint);
  // Проигравшая гонку модель может упасть позже, когда её уже никто не ждёт.
  first.catch(() => {});
  const early = await settledWithin(first, HEDGE_MS);
  if (early?.ok) return early.value;
  if (early && !passesOn(early.error)) throw early.error;
  modelLog?.warn(
    early ? { reason: errorText(early.error) } : { waitedMs: HEDGE_MS },
    early
      ? "WhisperX не расшифровала, беру быструю сборку"
      : "WhisperX не ответила быстро, запускаю быструю сборку параллельно",
  );
  const second = transcribeBackup(source, hint);
  return early ? second : firstFulfilled([first, second]);
}

/** Сколько WhisperX работает одна, прежде чем ей на подмогу запускается быстрая сборка. */
const HEDGE_MS = 12_000;

/** WhisperX ничего не услышала: пробуем другую модель, а не отвечаем пустотой. */
class NoSpeech extends Error {}

async function runWhisperX(
  version: string,
  source: string,
  hint: string,
): Promise<string> {
  const output = (await runPrediction(
    { version, name: "whisperx" },
    { audio_file: source, language: "ru", initial_prompt: hint, temperature: 0 },
    60_000,
  )) as { segments?: { text?: string }[] } | null;
  const text = (output?.segments ?? [])
    .map((segment) => segment.text ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) throw new NoSpeech("WhisperX вернула пустую расшифровку");
  return text;
}

/** Быстрая сборка, а если и она не ответила — `openai/whisper`. */
async function transcribeBackup(source: string, hint: string): Promise<string> {
  const fast = fastWhisperVersion();
  if (fast) {
    try {
      const output = (await runPrediction(
        { version: fast, name: "incredibly-fast-whisper" },
        { audio: source, task: "transcribe", language: "russian" },
        45_000,
      )) as { text?: string } | null;
      return output?.text?.trim() ?? "";
    } catch (cause) {
      if (!passesOn(cause)) throw cause;
      modelLog?.warn(
        { reason: errorText(cause) },
        "быстрая расшифровка не ответила, пробую openai/whisper",
      );
    }
  }
  const output = (await runPrediction(
    { version: env.REPLICATE_WHISPER_VERSION, name: "openai/whisper" },
    { audio: source, language: "ru", transcription: "plain text", initial_prompt: hint },
    120_000,
  )) as { transcription?: string } | null;
  return output?.transcription?.trim() ?? "";
}

/** Можно ли с этой ошибкой идти к следующей модели. */
function passesOn(cause: unknown): boolean {
  return (
    cause instanceof NoSpeech ||
    (cause instanceof ReplicateError && ![401, 402, 403].includes(cause.code))
  );
}

function errorText(cause: unknown): string {
  return (cause instanceof Error ? cause.message : String(cause)).slice(0, 200);
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Итог обещания, если оно успело за `ms`, иначе `null`, и обещание работает дальше. */
async function settledWithin<T>(
  promise: Promise<T>,
  ms: number,
): Promise<Settled<T> | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): Settled<T> => ({ ok: true, value }),
        (error: unknown): Settled<T> => ({ ok: false, error }),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Первый успешный ответ. Упали все — ошибка той, что не пускает дальше (ключ, деньги), если
 * такая есть: она говорит владельцу, что делать, а сбой соединения — нет.
 */
async function firstFulfilled<T>(promises: Promise<T>[]): Promise<T> {
  try {
    return await Promise.any(promises);
  } catch (cause) {
    const errors = cause instanceof AggregateError ? cause.errors : [cause];
    throw errors.find((error) => !passesOn(error)) ?? errors[errors.length - 1];
  }
}

/**
 * Фразы, которые Whisper дописывает к тишине в конце записи: он учился на субтитрах, и
 * русские субтитры часто кончаются подписью их автора. Срезаются только с конца и только
 * целиком: в середине голосового такие слова могли прозвучать на самом деле.
 */
const HALLUCINATED_TAILS = [
  /[^.!?…]*DimaTorzok[^.!?…]*[.!?…]*$/i,
  /Субтитры\s+(?:создавал|сделал|делал|подготовил[а-я]*)[^.!?…]*[.!?…]*$/i,
  /Редактор субтитров\s+[А-ЯЁ]\.\s*[А-ЯЁ][а-яё]+[.!?…]*$/,
  /Корректор\s+[А-ЯЁ]\.\s*[А-ЯЁ][а-яё]+[.!?…]*$/,
  /Продолжение следует[.!?…]*$/i,
  /Спасибо за просмотр[.!?…]*$/i,
  /Подписывайтесь на (?:наш )?канал[^.!?…]*[.!?…]*$/i,
];

export function dropHallucinations(text: string): string {
  let result = text.trim();
  for (let changed = true; changed;) {
    changed = false;
    for (const tail of HALLUCINATED_TAILS) {
      const next = result.replace(tail, "").trim();
      if (next !== result) {
        result = next;
        changed = true;
      }
    }
  }
  return result;
}

/** Whisper large-v3 с подсказкой и отсечением тишины (`victor-upmeet/whisperx`). */
const WHISPERX_VERSION =
  "655845d6190ef70573c669245f245892cd039df4b880a1e3a65852c09252f5cc";

/** Пустое значение настройки — без WhisperX, сразу быстрая сборка. */
function whisperxVersion(): string {
  return env.REPLICATE_WHISPERX_VERSION ?? WHISPERX_VERSION;
}

/** Версия Whisper large-v3 на быстром железе (`vaibhavs10/incredibly-fast-whisper`). */
const FAST_WHISPER_VERSION =
  "c6433aab18b7318bbae316495f1a097fc067deef7d59dc2f33e45077ae5956c7";

/**
 * Запасная расшифровка. Старое имя настройки, `REPLICATE_WHISPER_FALLBACK_VERSION`,
 * читается тоже. Пустое значение — сразу `openai/whisper`.
 */
function fastWhisperVersion(): string {
  return (
    env.REPLICATE_WHISPER_FAST_VERSION ??
    env.REPLICATE_WHISPER_FALLBACK_VERSION ??
    FAST_WHISPER_VERSION
  );
}
