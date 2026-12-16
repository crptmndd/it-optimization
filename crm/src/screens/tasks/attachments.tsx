import { Check, FileText, Paperclip, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { ApiError, apiUrl } from "@/api/client";
import {
  deleteTaskAttachment,
  deleteTaskAttachments,
  uploadTaskAttachment,
  type TaskAttachment,
} from "@/api/tasks";
import { Button, ErrorNote } from "@/components/ui";
import { VoicePlayer } from "@/components/voice-player";
import { cn } from "@/lib/cn";

/**
 * Файлы задачи: скриншоты, документы от клиента. Чаще всего приходят из телеграма вместе с
 * поручением, но прикрепить можно и здесь — кнопкой, перетащив файл на блок или вставив
 * из буфера обмена (Ctrl+V в любом месте окна). Как и подзадачи, всё сохраняется сразу,
 * без кнопки «Сохранить» у окна.
 *
 * Голосовые стоят отдельно, плеером сразу над заметками: там их расшифровка. В «Файлы», их
 * число и «Удалить все» они не входят.
 *
 * Удалить можно один файл, выбранные или все разом. Картинки показаны миниатюрами,
 * остальное — строкой со значком. Открываются по ссылке на API: файл отдаётся только
 * вошедшему и только тем, кому видна задача.
 */

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} МБ`;
}

function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof ApiError ? cause.message : fallback;
}

function filesWord(count: number): string {
  const tens = count % 100;
  const ones = count % 10;
  if (tens >= 11 && tens <= 14) return "файлов";
  if (ones === 1) return "файл";
  if (ones >= 2 && ones <= 4) return "файла";
  return "файлов";
}

const PASTE_KEY =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent)
    ? "⌘V"
    : "Ctrl+V";

/**
 * Скриншот из буфера браузер называет «image.png», и в списке их было бы десять
 * одинаковых. Даём имя со временем, как у скриншотов в системе.
 */
function named(file: File): File {
  if (file.name && !/^image\.(png|jpe?g|gif|webp)$/i.test(file.name)) return file;
  const extension = (file.type.split("/")[1] ?? "png").replace("jpeg", "jpg");
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
  return new File([file], `Скриншот ${stamp}.${extension}`, { type: file.type });
}

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA")
  );
}

/** Файлы из буфера. Некоторые браузеры кладут картинку только в `items`, а `files` пуст. */
function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = [...data.files];
  if (files.length > 0) return files;
  return [...data.items]
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/**
 * Вставка из буфера ловится во всём окне, а не только над блоком файлов: снял скриншот,
 * открыл задачу, нажал Ctrl+V — и он здесь, даже если курсор стоит в названии.
 *
 * Не берётся одно: текст из Word и Excel. Они кладут в буфер вместе с текстом его же
 * картинку, и в поле ввода это вставка текста, а не файла; выдаёт их RTF, которого нет
 * ни у скриншота, ни у картинки, скопированной из браузера или телеграма. Раньше вместо
 * RTF проверялся любой текст, и в поле не вставлялась картинка, к которой браузер или
 * мессенджер приложил подпись или адрес. Теперь такой файл прикрепляется, а текст, если он
 * есть и курсор в поле, вставляется туда как обычно.
 */
function usePastedFiles(enabled: boolean, onFiles: (files: File[]) => void): void {
  const latest = useRef(onFiles);
  useEffect(() => {
    latest.current = onFiles;
  });
  useEffect(() => {
    if (!enabled) return;
    function onPaste(event: ClipboardEvent) {
      const data = event.clipboardData;
      const files = clipboardFiles(data);
      if (files.length === 0) return;
      const editable = isEditable(event.target);
      if (editable && data?.types.includes("text/rtf")) return;
      const text = data?.getData("text/plain").trim() ?? "";
      if (!editable || !text) event.preventDefault();
      latest.current(files.map(named));
    }
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [enabled]);
}

/** Перетаскивание на блок: подсветка, пока файл над ним, и сами файлы на отпускании. */
function useDropZone(onFiles: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  return {
    dragging,
    props: {
      onDragOver: (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragging(true);
      },
      onDragLeave: () => setDragging(false),
      onDrop: (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        setDragging(false);
        onFiles([...event.dataTransfer.files]);
      },
    },
  };
}

/** Подпись под кнопкой: на телефоне нечего перетаскивать и нечем нажать Ctrl+V. */
function DropHint() {
  return (
    <span className="text-muted-foreground hidden text-[13px] md:inline">
      или перетащите сюда, или вставьте скриншот: {PASTE_KEY}
    </span>
  );
}

/** «Голосовое 16.12.2026 14.05»: расширение человеку ничего не говорит. */
function recordingLabel(item: TaskAttachment): string {
  return item.fileName.replace(/\.(ogg|oga|opus|mp3|m4a)$/i, "");
}

/** Кружок выбора — того же вида, что у подзадач и строк задач. */
function Tick({ on, className }: { on: boolean; className?: string }) {
  return (
    <span
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full transition",
        on
          ? "bg-accent text-accent-foreground"
          : "bg-background/90 ring-foreground/30 ring-2 ring-inset",
        className,
      )}
    >
      {on && <Check size={12} strokeWidth={3} />}
    </span>
  );
}

export function AttachmentsPanel({
  taskId,
  load,
  onCount,
}: {
  taskId: string;
  /** Сколько файлов стало: метке на карточке за окном незачем ждать перезагрузки. */
  onCount?: (taskId: string, count: number) => void;
  /** Из той же карточки, что подзадачи и заметки: окно делает один запрос. */
  load: Promise<TaskAttachment[]>;
}) {
  const [list, setList] = useState<TaskAttachment[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** Режим выбора: миниатюры и строки не открываются, а отмечаются для удаления. */
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    load.then((items) => alive && setList(items)).catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [load]);

  /** По одному: так порядок на экране — это порядок загрузки, а сбой называет свой файл. */
  async function add(files: File[]) {
    if (files.length === 0) return;
    setError(null);
    setUploading((count) => count + files.length);
    for (const file of files) {
      try {
        const saved = await uploadTaskAttachment(taskId, file);
        setList((current) => [...(current ?? []), saved]);
      } catch (cause) {
        setError(`«${file.name}»: ${messageOf(cause, "не удалось загрузить")}`);
      } finally {
        setUploading((count) => count - 1);
      }
    }
  }

  /**
   * Пока список файлов не пришёл, вставку не берём: ответ загрузки лёг бы поверх только
   * что прикреплённого.
   */
  usePastedFiles(list !== null, (files) => {
    root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    void add(files);
  });
  const drop = useDropZone((files) => void add(files));

  function stopSelecting() {
    setSelecting(false);
    setSelected(new Set());
  }

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** Один, выбранные или все. Из списка уходят сразу, при сбое возвращаются на место. */
  async function remove(items: TaskAttachment[]) {
    if (items.length === 0) return;
    const question =
      items.length === 1
        ? items[0]!.audio
          ? `Удалить «${recordingLabel(items[0]!)}»? Расшифровка в заметках останется, а переслушать будет нечего.`
          : `Удалить «${items[0]!.fileName}»?`
        : `Удалить ${items.length} ${filesWord(items.length)}? Вернуть их будет нельзя.`;
    if (!confirm(question)) return;
    const ids = new Set(items.map((item) => item.id));
    setError(null);
    setList((current) => current?.filter((item) => !ids.has(item.id)) ?? current);
    stopSelecting();
    try {
      if (items.length === 1) await deleteTaskAttachment(taskId, items[0]!.id);
      else await deleteTaskAttachments(taskId, [...ids]);
    } catch (cause) {
      setList((current) =>
        current
          ? [...current, ...items].sort((left, right) =>
              left.createdAt.localeCompare(right.createdAt),
            )
          : current,
      );
      setError(messageOf(cause, "Не удалось удалить"));
    }
  }

  useEffect(() => {
    if (list) onCount?.(taskId, list.filter((item) => !item.audio).length);
  }, [list, taskId, onCount]);

  if (failed) {
    return <ErrorNote>Не удалось загрузить файлы</ErrorNote>;
  }

  const all = list?.filter((item) => !item.audio) ?? [];
  const recordings = list?.filter((item) => item.audio) ?? [];
  const images = all.filter((item) => item.image);
  const others = all.filter((item) => !item.image);
  const chosen = all.filter((item) => selected.has(item.id));

  return (
    <>
      <div
        ref={root}
        {...drop.props}
        className={cn(
          "-m-2 scroll-m-4 rounded-xl p-2 transition",
          drop.dragging && "bg-accent-soft ring-accent ring-2",
        )}
      >
        <div className="flex min-h-8 items-center gap-2">
          <h3 className="text-[15px] font-bold tracking-tight">Файлы</h3>
          {all.length > 0 && (
            <span className="text-muted-foreground text-[13px] font-semibold tabular-nums">
              {all.length}
            </span>
          )}
          {/* Один файл удаляет своя корзинка, выбирать там нечего. */}
          {all.length > 1 && (
            <div className="ml-auto flex items-center gap-1">
              {selecting ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setSelected(
                        chosen.length === all.length
                          ? new Set()
                          : new Set(all.map((item) => item.id)),
                      )
                    }
                  >
                    {chosen.length === all.length ? "Снять все" : "Выбрать все"}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={stopSelecting}>
                    Отмена
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setSelecting(true)}
                  >
                    Выбрать
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    onClick={() => void remove(all)}
                  >
                    Удалить все
                  </Button>
                </>
              )}
            </div>
          )}
        </div>

        {images.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-2">
            {images.map((item) => {
              const on = selected.has(item.id);
              return (
                <li key={item.id} className="group relative">
                  {selecting ? (
                    <button
                      type="button"
                      aria-pressed={on}
                      title={item.fileName}
                      onClick={() => toggle(item.id)}
                      className={cn(
                        "block size-20 overflow-hidden rounded-lg border transition",
                        on ? "border-accent ring-accent ring-2" : "border-border",
                      )}
                    >
                      <img
                        src={apiUrl(item.url)}
                        alt={item.fileName}
                        loading="lazy"
                        className={cn("size-full object-cover", on && "opacity-80")}
                      />
                      <Tick on={on} className="absolute top-1 left-1" />
                    </button>
                  ) : (
                    <>
                      <a
                        href={apiUrl(item.url)}
                        target="_blank"
                        rel="noreferrer"
                        title={item.fileName}
                        className="border-border block size-20 overflow-hidden rounded-lg border"
                      >
                        <img
                          src={apiUrl(item.url)}
                          alt={item.fileName}
                          loading="lazy"
                          className="size-full object-cover"
                        />
                      </a>
                      <button
                        type="button"
                        aria-label={`Удалить: ${item.fileName}`}
                        title="Удалить"
                        onClick={() => void remove([item])}
                        className="bg-surface text-muted-foreground hover:text-danger absolute top-1 right-1 flex size-6 items-center justify-center rounded-md shadow transition group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
                      >
                        <Trash2 size={13} strokeWidth={2.25} />
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {others.length > 0 && (
          <ul className="mt-2 space-y-0.5">
            {others.map((item) =>
              selecting ? (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-pressed={selected.has(item.id)}
                    onClick={() => toggle(item.id)}
                    className="hover:bg-muted/60 -mx-1 flex min-h-9 w-[calc(100%+0.5rem)] items-center gap-2 rounded-lg px-1 text-left transition"
                  >
                    <Tick on={selected.has(item.id)} />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {item.fileName}
                    </span>
                    <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                      {sizeOf(item.size)}
                    </span>
                  </button>
                </li>
              ) : (
                <li key={item.id} className="group flex min-h-9 items-center gap-2">
                  <FileText size={16} className="text-muted-foreground shrink-0" />
                  <a
                    href={apiUrl(item.url)}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 flex-1 truncate text-sm hover:underline"
                  >
                    {item.fileName}
                  </a>
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    {sizeOf(item.size)}
                  </span>
                  <button
                    type="button"
                    aria-label={`Удалить: ${item.fileName}`}
                    title="Удалить"
                    onClick={() => void remove([item])}
                    className="text-muted-foreground hover:bg-danger-soft hover:text-danger flex size-7 shrink-0 items-center justify-center rounded-lg transition group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
                  >
                    <Trash2 size={15} strokeWidth={2.25} />
                  </button>
                </li>
              ),
            )}
          </ul>
        )}

        {selecting ? (
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={chosen.length === 0}
              onClick={() => void remove(chosen)}
              className="bg-danger-soft"
            >
              <Trash2 size={14} strokeWidth={2.25} />
              {chosen.length > 0
                ? `Удалить выбранные (${chosen.length})`
                : "Удалить выбранные"}
            </Button>
            <span className="text-muted-foreground text-[13px]">
              Отметьте файлы, которые удалить
            </span>
          </div>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => input.current?.click()}
              disabled={list === null}
            >
              <Paperclip size={14} strokeWidth={2.25} />
              Прикрепить файл
            </Button>
            {uploading > 0 ? (
              <span className="text-muted-foreground text-[13px]">Загружаем…</span>
            ) : (
              <DropHint />
            )}
            <input
              ref={input}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                // Тот же файл можно выбрать снова, если первая попытка сорвалась.
                event.target.value = "";
                void add(files);
              }}
            />
          </div>
        )}

        {error && (
          <div className="mt-2">
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}
      </div>
      {recordings.length > 0 && (
        <section className="mt-5">
          <h3 className="text-[15px] font-bold tracking-tight">
            {recordings.length === 1 ? "Голосовое" : "Голосовые"}
          </h3>
          <ul className="mt-2 space-y-2">
            {recordings.map((item) => (
              <li key={item.id}>
                <VoicePlayer
                  src={apiUrl(item.url)}
                  label={recordingLabel(item)}
                  onDelete={() => void remove([item])}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/**
 * Файлы новой задачи. Вешать их пока не на что, поэтому они лежат в окне и уходят на сервер
 * сразу после того, как задача создана (`saveDraftFiles`). Раньше блока здесь не было
 * вовсе: скриншот, вставленный в окно новой задачи, молча пропадал, и прикрепить его можно
 * было, только сохранив задачу и открыв её снова.
 */
export function AttachmentsDraft({
  files,
  onChange,
}: {
  files: File[];
  onChange: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const add = (more: File[]) => {
    if (more.length > 0) onChange([...files, ...more]);
  };
  usePastedFiles(true, (pasted) => {
    root.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    add(pasted);
  });
  const drop = useDropZone(add);

  // Миниатюры из самих файлов: на сервере их ещё нет.
  const previews = useMemo(
    () =>
      files.map((file) =>
        file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
      ),
    [files],
  );
  useEffect(
    () => () => previews.forEach((url) => url && URL.revokeObjectURL(url)),
    [previews],
  );

  const remove = (index: number) => onChange(files.filter((_, at) => at !== index));
  const images = files.flatMap((file, index) =>
    previews[index] ? [{ file, index, url: previews[index]! }] : [],
  );
  const others = files.flatMap((file, index) =>
    previews[index] ? [] : [{ file, index }],
  );

  return (
    <div
      ref={root}
      {...drop.props}
      className={cn(
        "-m-2 scroll-m-4 rounded-xl p-2 transition",
        drop.dragging && "bg-accent-soft ring-accent ring-2",
      )}
    >
      <div className="flex min-h-8 items-center gap-2">
        <h3 className="text-[15px] font-bold tracking-tight">Файлы</h3>
        {files.length > 0 && (
          <span className="text-muted-foreground text-[13px] font-semibold tabular-nums">
            {files.length}
          </span>
        )}
      </div>

      {images.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-2">
          {images.map(({ file, index, url }) => (
            <li key={`${index}-${file.name}`} className="group relative">
              <div
                title={file.name}
                className="border-border block size-20 overflow-hidden rounded-lg border"
              >
                <img src={url} alt={file.name} className="size-full object-cover" />
              </div>
              <button
                type="button"
                aria-label={`Убрать: ${file.name}`}
                title="Убрать"
                onClick={() => remove(index)}
                className="bg-surface text-muted-foreground hover:text-danger absolute top-1 right-1 flex size-6 items-center justify-center rounded-md shadow transition group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
              >
                <Trash2 size={13} strokeWidth={2.25} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {others.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {others.map(({ file, index }) => (
            <li
              key={`${index}-${file.name}`}
              className="group flex min-h-9 items-center gap-2"
            >
              <FileText size={16} className="text-muted-foreground shrink-0" />
              <span className="min-w-0 flex-1 truncate text-sm">{file.name}</span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                {sizeOf(file.size)}
              </span>
              <button
                type="button"
                aria-label={`Убрать: ${file.name}`}
                title="Убрать"
                onClick={() => remove(index)}
                className="text-muted-foreground hover:bg-danger-soft hover:text-danger flex size-7 shrink-0 items-center justify-center rounded-lg transition group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
              >
                <Trash2 size={15} strokeWidth={2.25} />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => input.current?.click()}
        >
          <Paperclip size={14} strokeWidth={2.25} />
          Прикрепить файл
        </Button>
        <DropHint />
        <input
          ref={input}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const picked = [...(event.target.files ?? [])];
            event.target.value = "";
            add(picked);
          }}
        />
      </div>
    </div>
  );
}

/**
 * Файлы из окна новой задачи — на только что созданную задачу, по одному. Возвращает, что
 * не загрузилось: задача уже есть, и окно откроется на ней с этим списком, а не потеряет
 * файлы молча.
 */
export async function saveDraftFiles(taskId: string, files: File[]): Promise<string[]> {
  const failed: string[] = [];
  for (const file of files) {
    try {
      await uploadTaskAttachment(taskId, file);
    } catch (cause) {
      failed.push(`«${file.name}» (${messageOf(cause, "не удалось загрузить")})`);
    }
  }
  return failed;
}
