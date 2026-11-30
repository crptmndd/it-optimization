import { Plus, X } from "lucide-react";
import { useEffect, useState, type KeyboardEvent } from "react";
import { ApiError } from "@/api/client";
import {
  addMonth,
  listMonths,
  markMonth,
  removeMonth,
  type Project,
  type ProjectMonth,
} from "@/api/projects";
import { MarkButton } from "@/components/mark-button";
import { Button, ErrorNote, Input, LoadingRows } from "@/components/ui";
import { formatDate, periodLabel } from "@/lib/dates";

/**
 * Месяцы помесячного проекта: одна строка на месяц, две галочки — «Оплачено» и «Акт
 * выставлен». Строка появляется сама: за текущий месяц, когда проект взят в работу, а
 * дальше каждое первое число. Сумм здесь нет: важно, оплачен ли месяц и выставлен ли акт.
 *
 * Месяц без записей («нет счёта») — тоже строка: первая отметка заводит и счёт, и акт.
 */

/** Сколько месяцев видно сразу: у проекта за год их дюжина, а смотрят последние. */
const SHOWN = 12;

/** «Ноябрь 2026» с заглавной: строка начинается с месяца. */
function title(period: string): string {
  const label = periodLabel(period);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function failure(cause: unknown): string {
  return cause instanceof ApiError ? cause.message : "Не удалось сохранить";
}

export function ProjectMonths({
  project,
  onChanged,
}: {
  project: Pick<Project, "id" | "status" | "archivedAt">;
  /** Плашки оплаты на доске и в списке считает сервер: им нужен новый ответ. */
  onChanged: () => void;
}) {
  const projectId = project.id;
  const [months, setMonths] = useState<ProjectMonth[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [period, setPeriod] = useState("");

  useEffect(() => {
    let alive = true;
    listMonths(projectId)
      .then((next) => alive && setMonths(next))
      .catch((cause: unknown) => {
        if (!alive) return;
        setError(cause instanceof ApiError ? cause.message : "Не удалось загрузить");
        setMonths([]);
      });
    return () => {
      alive = false;
    };
  }, [projectId]);

  /** Одна отметка за раз: ответ сервера — весь список, и он заменяет прежний. */
  async function change(action: () => Promise<ProjectMonth[]>) {
    setError(null);
    setBusy(true);
    try {
      setMonths(await action());
      onChanged();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  }

  async function add() {
    if (!period) return;
    await change(() => addMonth(projectId, period));
    setPeriod("");
    setAdding(false);
  }

  /** Enter здесь значит «добавить месяц», а не «сохранить проект». */
  function addOnEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void add();
  }

  function remove(month: ProjectMonth) {
    if (!confirm(`Удалить счёт и акт за ${periodLabel(month.period)}?`)) return;
    void change(() => removeMonth(projectId, month.period));
  }

  const shown = all ? months : months?.slice(0, SHOWN);
  const hidden = (months?.length ?? 0) - (shown?.length ?? 0);

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-bold">Счета и акты по месяцам</span>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => setAdding((it) => !it)}
        >
          <Plus size={15} strokeWidth={2.5} />
          Добавить месяц
        </Button>
      </div>

      {adding && (
        <div className="bg-muted/50 mt-3 flex flex-wrap items-end gap-2 rounded-xl p-2.5">
          <Input
            type="month"
            value={period}
            onChange={(event) => setPeriod(event.target.value)}
            onKeyDown={addOnEnter}
            aria-label="Месяц"
            className="w-44"
          />
          {/* type="button": форма проекта снаружи, и submit сохранил бы её. */}
          <Button
            type="button"
            variant="secondary"
            onClick={() => void add()}
            disabled={busy || !period}
          >
            Добавить
          </Button>
        </div>
      )}

      {error && (
        <div className="mt-3">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}

      <div className="mt-2">
        {months === null ? (
          <LoadingRows rows={2} />
        ) : months.length === 0 ? (
          <p className="text-muted-foreground py-1 text-sm">
            {project.archivedAt
              ? "Проект в архиве: новые месяцы не появляются."
              : project.status === "active"
                ? "Пока ничего."
                : "Месяцы появятся сами, когда проект будет в работе."}
          </p>
        ) : (
          <ul className="divide-border divide-y">
            {shown?.map((month) => (
              <li
                key={month.period}
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2"
              >
                <span className="min-w-36 flex-1 text-sm font-semibold">
                  {title(month.period)}
                  {month.missing && (
                    <span className="text-danger ml-2 text-xs font-medium">
                      нет счёта
                    </span>
                  )}
                </span>
                <span className="flex items-center gap-2">
                  <MarkButton
                    on={month.paidAt !== null}
                    label="Оплачено"
                    title={
                      month.paidAt ? `отмечено ${formatDate(month.paidAt)}` : undefined
                    }
                    disabled={busy}
                    onToggle={() =>
                      void change(() =>
                        markMonth(projectId, month.period, {
                          paid: month.paidAt === null,
                        }),
                      )
                    }
                  />
                  <MarkButton
                    on={month.actIssuedAt !== null}
                    label="Акт выставлен"
                    title={
                      month.actIssuedAt
                        ? `отмечено ${formatDate(month.actIssuedAt)}`
                        : undefined
                    }
                    disabled={busy}
                    onToggle={() =>
                      void change(() =>
                        markMonth(projectId, month.period, {
                          actIssued: month.actIssuedAt === null,
                        }),
                      )
                    }
                  />
                  <button
                    type="button"
                    onClick={() => remove(month)}
                    disabled={busy || month.missing}
                    aria-label={`Удалить записи за ${periodLabel(month.period)}`}
                    title="Удалить записи за месяц"
                    className="text-muted-foreground hover:bg-muted hover:text-danger flex size-8 shrink-0 items-center justify-center rounded-lg transition disabled:invisible"
                  >
                    <X size={15} strokeWidth={2.25} />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}

        {hidden > 0 && (
          <button
            type="button"
            onClick={() => setAll(true)}
            className="text-muted-foreground hover:text-foreground mt-2 text-[13px] font-semibold transition"
          >
            Показать ещё {hidden}
          </button>
        )}
      </div>
    </div>
  );
}
