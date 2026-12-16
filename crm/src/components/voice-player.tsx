import { Download, Pause, Play, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

/**
 * Плеер голосового: пуск, перемотка, скорость. Свой, а не встроенный в браузер: у того в
 * каждом браузере своя высота и цвета, и в строку с расшифровкой он не встаёт.
 *
 * Голосовые телеграма — Ogg Opus. Старый Safari его не играет: тогда вместо плеера честная
 * строка и ссылка на файл, а не кнопка, которая молчит.
 */

const SPEEDS = [1, 1.5, 2] as const;

/** Играет одно: второе голосовое поверх первого не разобрать. */
let playing: HTMLAudioElement | null = null;

function clock(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export function VoicePlayer({
  src,
  label,
  onDelete,
}: {
  src: string;
  /** «Голосовое 16.12.2026 14.05» — подпись строки и имя для чтения с экрана. */
  label: string;
  onDelete?: () => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [on, setOn] = useState(false);
  const [at, setAt] = useState(0);
  const [length, setLength] = useState<number | null>(null);
  const [speed, setSpeed] = useState(0);
  const [failed, setFailed] = useState(false);

  // Окно закрыли посреди записи: звук не должен остаться без кнопки «пауза».
  useEffect(() => {
    const element = audio.current;
    return () => {
      element?.pause();
      if (playing === element) playing = null;
    };
  }, []);

  function toggle() {
    const element = audio.current;
    if (!element) return;
    if (!element.paused) {
      element.pause();
      return;
    }
    if (playing && playing !== element) playing.pause();
    playing = element;
    element.playbackRate = SPEEDS[speed]!;
    // Отказ приходит и событием `error`, строка сменится там. `AbortError` — это быстрая пауза.
    element.play().catch(() => {});
  }

  function nextSpeed() {
    const next = (speed + 1) % SPEEDS.length;
    setSpeed(next);
    if (audio.current) audio.current.playbackRate = SPEEDS[next]!;
  }

  function seek(seconds: number) {
    if (audio.current) audio.current.currentTime = seconds;
    setAt(seconds);
  }

  function readLength(element: HTMLAudioElement) {
    setLength(Number.isFinite(element.duration) ? element.duration : null);
  }

  return (
    <div className="group bg-field rounded-xl px-2.5 py-2">
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onPlay={() => setOn(true)}
        onPause={() => setOn(false)}
        onEnded={() => seek(0)}
        onTimeUpdate={(event) => setAt(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => readLength(event.currentTarget)}
        onDurationChange={(event) => readLength(event.currentTarget)}
        onError={() => setFailed(true)}
      />
      <div className="flex items-center gap-2.5">
        {failed ? (
          <p className="text-muted-foreground min-w-0 flex-1 text-[13px]">
            Этот браузер не воспроизвёл запись.{" "}
            <a
              href={src}
              target="_blank"
              rel="noreferrer"
              className="text-foreground inline-flex items-center gap-1 font-semibold underline underline-offset-2"
            >
              <Download size={13} strokeWidth={2.25} />
              Открыть файл
            </a>{" "}
            или нажмите «🎙 Прослушать» под задачей в боте.
          </p>
        ) : (
          <>
            <button
              type="button"
              onClick={toggle}
              aria-label={`${on ? "Пауза" : "Прослушать"}: ${label}`}
              className="bg-foreground text-background flex size-9 shrink-0 items-center justify-center rounded-full transition active:scale-95"
            >
              {on ? (
                <Pause size={16} strokeWidth={2.5} fill="currentColor" />
              ) : (
                // Треугольник левее своей середины: без сдвига он кажется съехавшим.
                <Play
                  size={16}
                  strokeWidth={2.5}
                  fill="currentColor"
                  className="ml-0.5"
                />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={length ?? 0}
              step={0.1}
              value={Math.min(at, length ?? 0)}
              disabled={length === null}
              onChange={(event) => seek(Number(event.target.value))}
              aria-label={`Перемотка: ${label}`}
              aria-valuetext={clock(at)}
              className="accent-foreground h-9 min-w-0 flex-1 cursor-pointer disabled:cursor-default"
            />
            <span className="text-muted-foreground shrink-0 text-xs font-medium tabular-nums">
              {clock(at)}
              {length !== null && ` / ${clock(length)}`}
            </span>
            <button
              type="button"
              onClick={nextSpeed}
              aria-label={`Скорость ${SPEEDS[speed]}, нажмите, чтобы сменить`}
              title="Скорость"
              className={cn(
                "hover:bg-disabled h-7 w-9 shrink-0 rounded-lg text-xs font-bold tabular-nums transition",
                speed === 0 && "text-muted-foreground",
              )}
            >
              {SPEEDS[speed]}×
            </button>
          </>
        )}
        {onDelete && (
          <button
            type="button"
            aria-label={`Удалить: ${label}`}
            title="Удалить"
            onClick={onDelete}
            className="text-muted-foreground hover:bg-danger-soft hover:text-danger flex size-7 shrink-0 items-center justify-center rounded-lg transition"
          >
            <Trash2 size={15} strokeWidth={2.25} />
          </button>
        )}
      </div>
      <p className="text-muted-foreground mt-0.5 truncate pl-0.5 text-xs font-medium">
        {label}
      </p>
    </div>
  );
}
