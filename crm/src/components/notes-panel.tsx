import { Pencil } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from "react";
import { ApiError } from "@/api/client";
import type { Note } from "@/api/leads";
import { memberLabel } from "@/api/team";
import { Button, ErrorNote, LoadingRows, Textarea } from "@/components/ui";
import { formatDateTime } from "@/lib/dates";
import { PersonChip } from "./person-chip";

/** Предел сервера: `NOTE_MAX_LENGTH` в `server/src/crm/notes.ts`, приложения собираются порознь. */
const NOTE_MAX_LENGTH = 4000;

/**
 * Что не так с текстом заметки, `null` — всё в порядке. Сервер ответил бы общим «Некорректные
 * данные», и причину пришлось бы угадывать. `maxLength` на поле здесь не годится: он молча
 * обрезал бы вставленный текст.
 */
export function noteProblem(text: string): string | null {
  return text.trim().length > NOTE_MAX_LENGTH
    ? `Заметка должна быть не длиннее ${NOTE_MAX_LENGTH} символов`
    : null;
}

/**
 * Метка расшифровки в начале заметки. Править её незачем: «дословно» на «исправлено» сервер
 * меняет сам, поэтому в поле правки её нет. Слова те же, что в `notify/notifications.ts`.
 */
const VOICE_MARK = /^\s*🎙 Голосом, (?:дословно|исправлено):\s*/u;

function isTranscript(body: string): boolean {
  return body.includes("🎙 Голосом, ");
}

export interface NotesHandle {
  /**
   * Добавить то, что вписано в поле, но не отправлено. Вызывается перед сохранением окна:
   * человек видит текст и считает, что он никуда не денется. `false` — не вышло, ошибка
   * уже на экране.
   */
  flush: () => Promise<boolean>;
}

/**
 * Заметки к записи — одинаково у лида, проекта, задачи и клиента.
 *
 * Хранятся одной полиморфной таблицей на сервере, поэтому и здесь один
 * компонент: четыре копии этой формы разошлись бы поведением на второй правке.
 * Загрузка и отправка приходят снаружи — компонент не знает, к чему привязан.
 */
export function NotesPanel({
  ref,
  load,
  add,
  edit,
  hint,
  savedWithForm,
}: {
  ref?: Ref<NotesHandle>;
  load: () => Promise<Note[]>;
  add: (body: string) => Promise<Note>;
  /** Есть только у задач: остальные заметки сервер править не даёт. */
  edit?: (note: Note, body: string) => Promise<Note>;
  hint?: string;
  savedWithForm?: boolean;
}) {
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  /** Заметка в пути: «Сохранить» сразу за «Добавить заметку» не должно завести вторую. */
  const sending = useRef<Promise<boolean> | null>(null);

  const refresh = useCallback(() => {
    setError(null);
    load()
      .then(setNotes)
      .catch((cause: unknown) => {
        setError(cause instanceof ApiError ? cause.message : "Не удалось загрузить");
        setNotes([]);
      });
  }, [load]);

  useEffect(refresh, [refresh]);

  async function send(body: string): Promise<boolean> {
    setSaving(true);
    setError(null);
    try {
      const note = await add(body);
      // Дописываем в конец, не перезагружая список: хронология сверху вниз, и
      // ответ сервера уже содержит автора и время.
      setNotes((current) => [...(current ?? []), note]);
      setDraft("");
      return true;
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Не удалось сохранить");
      return false;
    } finally {
      sending.current = null;
      setSaving(false);
    }
  }

  function submit(): Promise<boolean> {
    if (sending.current) return sending.current;
    const body = draft.trim();
    if (!body) return Promise.resolve(true);
    const problem = noteProblem(body);
    if (problem) {
      setError(problem);
      return Promise.resolve(false);
    }
    sending.current = send(body);
    return sending.current;
  }

  /** Правка заметки: своей кнопкой или вместе с окном. Тот же текст — просто закрыть поле. */
  async function saveEdit(): Promise<boolean> {
    if (!edit || !editing) return true;
    const note = notes?.find((item) => item.id === editing.id);
    const text = editing.text.trim();
    if (!note || text === note.body.replace(VOICE_MARK, "").trim()) {
      setEditing(null);
      return true;
    }
    const problem = text ? noteProblem(text) : "Заметка не может быть пустой";
    if (problem) {
      setError(problem);
      return false;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await edit(note, text);
      setNotes(
        (current) =>
          current?.map((item) => (item.id === saved.id ? saved : item)) ?? null,
      );
      setEditing(null);
      return true;
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Не удалось сохранить");
      return false;
    } finally {
      setSaving(false);
    }
  }

  useImperativeHandle(ref, () => ({
    flush: async () => (await saveEdit()) && (await submit()),
  }));

  return (
    <NotesView
      notes={notes}
      draft={draft}
      onDraftChange={setDraft}
      onSubmit={() => void submit()}
      saving={saving}
      error={error}
      hint={hint}
      savedWithForm={savedWithForm}
      {...(edit && {
        editing,
        onEditingChange: setEditing,
        onEditingSave: () => void saveEdit(),
      })}
    />
  );
}

/**
 * Вид отдельно от данных: карточка лида получает заметки одним запросом вместе с самим
 * лидом, и `NotesPanel` с его загрузкой дал бы лишний запрос ради той же картинки.
 */
export function NotesView({
  notes,
  draft,
  onDraftChange,
  onSubmit,
  saving = false,
  error,
  hint = "Пока пусто. Здесь удобно держать то, что не влезает в поля.",
  placeholder = "Что обсудили, о чём договорились",
  savedWithForm = false,
  editing = null,
  onEditingChange,
  onEditingSave,
}: {
  /** `null` — ещё загружаются. */
  notes: Note[] | null;
  draft: string;
  onDraftChange: (draft: string) => void;
  /** Не нужен только при `savedWithForm`: отправлять заметку отдельно там нечем. */
  onSubmit?: () => void;
  saving?: boolean;
  error?: string | null;
  hint?: string;
  placeholder?: string;
  /**
   * Заметка сохраняется кнопкой окна вокруг, как и его поля. Своей кнопки и подсказки
   * тогда нет, а ⌘Enter принадлежит форме.
   */
  savedWithForm?: boolean;
  /** Какая заметка открыта на правку и что в ней сейчас набрано. */
  editing?: { id: string; text: string } | null;
  onEditingChange?: (editing: { id: string; text: string } | null) => void;
  onEditingSave?: () => void;
}) {
  /*
   * ⌘Enter здесь добавляет заметку и дальше не идёт: у окна вокруг он значит «сохранить
   * и закрыть», а человек в этом поле говорит о заметке. При `savedWithForm` разницы нет,
   * и нажатие уходит форме целиком: она и заметку сохранит.
   */
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (savedWithForm) return;
    if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey)) return;
    event.preventDefault();
    event.stopPropagation();
    if (draft.trim() && !saving) onSubmit?.();
  }

  return (
    <div>
      <h3 className="text-[15px] font-bold tracking-tight">Заметки</h3>

      {notes === null ? (
        <div className="mt-2">
          <LoadingRows rows={2} />
        </div>
      ) : notes.length === 0 ? (
        !savedWithForm && <p className="text-muted-foreground mt-1 text-sm">{hint}</p>
      ) : (
        <ul className="divide-border mt-1 divide-y">
          {notes.map((note) => {
            const author = memberLabel(note.author) || "Кто-то";
            const open = editing?.id === note.id;
            const editLabel = isTranscript(note.body)
              ? "Исправить расшифровку"
              : "Исправить";
            return (
              <li key={note.id} className="flex gap-2.5 py-2.5">
                <PersonChip name={author} />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-[13px] font-semibold">{author}</span>
                    <span className="text-muted-foreground text-xs font-medium">
                      {formatDateTime(note.createdAt)}
                    </span>
                    {onEditingChange && note.editable && !open && (
                      <button
                        type="button"
                        onClick={() =>
                          onEditingChange({
                            id: note.id,
                            text: note.body.replace(VOICE_MARK, ""),
                          })
                        }
                        className="text-muted-foreground hover:text-foreground ml-auto flex items-center gap-1 text-xs font-semibold transition"
                      >
                        <Pencil size={12} strokeWidth={2.5} />
                        {editLabel}
                      </button>
                    )}
                  </p>
                  {open ? (
                    <NoteEditor
                      text={editing.text}
                      label={editLabel}
                      saving={saving}
                      onChange={(text) => onEditingChange?.({ id: note.id, text })}
                      onSave={() => onEditingSave?.()}
                      onCancel={() => onEditingChange?.(null)}
                    />
                  ) : (
                    <p className="mt-0.5 text-sm break-words whitespace-pre-wrap">
                      {note.body}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {error && (
        <div className="mt-3">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}

      <div className="mt-3">
        <Textarea
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          rows={2}
          placeholder={placeholder}
          aria-label="Новая заметка"
        />
        {/* type="button": форма записи снаружи, и submit сохранил бы её целиком.
            Лайм занят главной кнопкой окна. */}
        {!savedWithForm && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="mt-2"
            onClick={onSubmit}
            disabled={saving || !draft.trim()}
          >
            {saving ? "Сохраняем…" : "Добавить заметку"}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Поле правки на месте заметки. Растёт по тексту: минутная расшифровка — это десяток строк,
 * и читать её в окошке на две строки нельзя. Escape отменяет правку, а не закрывает окно
 * вокруг, ⌘Enter сохраняет правку, а не окно.
 */
function NoteEditor({
  text,
  label,
  saving,
  onChange,
  onSave,
  onCancel,
}: {
  text: string;
  label: string;
  saving: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);

  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      // Окно слушает Escape на документе, мимо React: до него событие доходить не должно.
      event.nativeEvent.stopImmediatePropagation();
      onCancel();
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      if (!saving) onSave();
    }
  }

  return (
    <div className="mt-1.5">
      <Textarea
        ref={field}
        value={text}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        rows={2}
        aria-label={label}
        className="resize-none overflow-hidden"
      />
      <div className="mt-2 flex gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={onSave}
          disabled={saving || !text.trim()}
        >
          {saving ? "Сохраняем…" : "Сохранить правку"}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Отмена
        </Button>
      </div>
    </div>
  );
}
