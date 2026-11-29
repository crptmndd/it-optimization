import { TelegramError } from "./telegram.js";

/**
 * Жив ли опрос телеграма — для `/health` и для журнала. Бот молчит по многим причинам,
 * и все они снаружи выглядят одинаково: туннель через сервер Вадима, токен, другой
 * процесс с тем же токеном, вебхук. Раньше узнать, какая из них, можно было только по
 * журналу на сервере, а тот за часы сбоя заполнялся строкой «опрос сорвался» каждые
 * 5 секунд, и запись о первой причине уходила в ротацию. Теперь состояние видно в
 * `GET /health`, а журнал получает одну внятную строку раз в 15 минут.
 */

interface PollState {
  started: boolean;
  lastOkAt: number | null;
  failingSince: number | null;
  problem: string | null;
}

const state: PollState = {
  started: false,
  lastOkAt: null,
  failingSince: null,
  problem: null,
};

export function markBotStarted(): void {
  state.started = true;
}

/** Опрос прошёл. Возвращает, сколько длился сбой, если он был: о восстановлении — в журнал. */
export function markPollOk(): number | null {
  const downFor = state.failingSince ? Date.now() - state.failingSince : null;
  state.lastOkAt = Date.now();
  state.failingSince = null;
  state.problem = null;
  return downFor;
}

/** Опрос сорвался. Возвращает, сколько уже длится сбой. */
export function markPollFailed(problem: string): number {
  state.failingSince ??= Date.now();
  state.problem = problem;
  return Date.now() - state.failingSince;
}

/**
 * Причина простыми словами. Только наши формулировки, без текста исключения: `/health`
 * открыт всем, а в сообщении сокета бывают внутренние адреса.
 */
export function describePollFailure(cause: unknown): string {
  if (cause instanceof TelegramError) {
    if (cause.code === 401) return "телеграм не принял токен бота: его перевыпустили?";
    if (cause.code === 409 && /webhook/i.test(cause.message)) {
      return "у бота включён вебхук, а опрос с ним не работает";
    }
    if (cause.code === 409)
      return "этого бота опрашивает другой процесс с тем же токеном";
    if (cause.code === 429) return "телеграм просит подождать (слишком много запросов)";
    if (cause.code >= 500) return `телеграм отвечает ошибкой ${cause.code}`;
    return `телеграм отказал: ${cause.code}`;
  }
  const error = cause as { name?: string; code?: string };
  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return "телеграм не ответил вовремя: туннель tg-tunnel завис?";
  }
  if (
    error.code === "ECONNREFUSED" ||
    error.code === "ENOTFOUND" ||
    error.code === "EAI_AGAIN"
  ) {
    return "нет соединения с туннелем tg-tunnel: контейнер не запущен или SSH не поднят";
  }
  if (error.code === "ECONNRESET" || error.code === "EPIPE") {
    return "соединение с телеграмом оборвалось: туннель или сервер Вадима";
  }
  if (error.code?.startsWith("ERR_TLS") || error.code?.includes("CERT")) {
    return "не сошлось шифрование с телеграмом: туннель ведёт не туда?";
  }
  return "опрос телеграма не прошёл";
}

/** Для `GET /health`: без токена бот выключен, и это не сбой. */
export function botHealth():
  | { state: "off" }
  | {
      state: "ok" | "down" | "starting";
      lastOkSecondsAgo: number | null;
      downForSeconds: number | null;
      problem: string | null;
    } {
  if (!state.started) return { state: "off" };
  const seconds = (at: number | null) =>
    at === null ? null : Math.round((Date.now() - at) / 1000);
  return {
    state: state.failingSince ? "down" : state.lastOkAt ? "ok" : "starting",
    lastOkSecondsAgo: seconds(state.lastOkAt),
    downForSeconds: seconds(state.failingSince),
    problem: state.problem,
  };
}
