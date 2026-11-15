import { Check, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { Task } from "@/api/tasks";
import { PersonChip } from "@/components/person-chip";
import { Badge, Button, EmptyState, List, SectionTitle } from "@/components/ui";
import { byUrgency, isClosed } from "./task-card";

/**
 * Итоги недели: кто что закрыл с понедельника по воскресенье и что не сделано в срок.
 * Админ смотрит это раз в неделю, в воскресенье. Доска для этого не годилась: задачи,
 * принятые «Проверено», уходят в архив, закрытые больше трёх дней назад — тоже, и в
 * колонке «Готово» оставалась малая часть недели. Здесь закрытые считаются вместе с
 * архивом. Не сделано — открытые задачи со сроком до конца недели, кроме убранных в
 * архив руками: их отложили сознательно.
 *
 * Те же итоги бот присылает админам в воскресенье (`server/src/notify/weekly.ts`). Неделя
 * считается в поясе браузера: команда сидит в одном.
 */

const NOBODY = "Без исполнителя";

function plusDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

/** Понедельник недели со сдвигом `offset` от текущей, 00:00. */
function mondayOf(offset: number): Date {
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return plusDays(start, -((start.getDay() + 6) % 7) + offset * 7);
}

/** «9–15 ноября» или «27 октября – 2 ноября». */
function periodLabel(start: Date): string {
  const sunday = plusDays(start, 6);
  const dayMonth = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" });
  return start.getMonth() === sunday.getMonth()
    ? `${start.getDate()}–${dayMonth.format(sunday)}`
    : `${dayMonth.format(start)} – ${dayMonth.format(sunday)}`;
}

interface Tally {
  done: number;
  open: number;
}

export function WeekReview({
  tasks,
  archive,
  renderRow,
}: {
  /** Открытые и не убранные в архив закрытые — то, что экран уже загрузил. */
  tasks: Task[];
  /** Архив: принятые «Проверено» и закрытые больше трёх дней назад. */
  archive: Task[];
  renderRow: (task: Task) => ReactNode;
}) {
  const [offset, setOffset] = useState(0);
  const start = mondayOf(offset);
  const from = start.getTime();
  const to = plusDays(start, 7).getTime();

  const { done, open, people } = useMemo(() => {
    const byId = new Map<string, Task>();
    for (const task of [...archive, ...tasks]) byId.set(task.id, task);
    const all = [...byId.values()].filter((task) => !task.parentId);

    const done = all
      .filter((task) => {
        if (task.status !== "done" || !task.completedAt) return false;
        const closed = Date.parse(task.completedAt);
        return closed >= from && closed < to;
      })
      .sort((left, right) =>
        (right.completedAt ?? "").localeCompare(left.completedAt ?? ""),
      );
    const open = all
      .filter(
        (task) =>
          !isClosed(task) && !task.archived && task.dueAt && Date.parse(task.dueAt) < to,
      )
      .sort(byUrgency);

    const tally = new Map<string, Tally>();
    const add = (list: Task[], key: keyof Tally) => {
      for (const task of list) {
        for (const name of task.developers.length > 0 ? task.developers : [NOBODY]) {
          const entry = tally.get(name) ?? { done: 0, open: 0 };
          entry[key] += 1;
          tally.set(name, entry);
        }
      }
    };
    add(done, "done");
    add(open, "open");
    const people = [...tally].sort(([a, left], [b, right]) => {
      if (a === NOBODY) return 1;
      if (b === NOBODY) return -1;
      return right.done - left.done || left.open - right.open || a.localeCompare(b, "ru");
    });
    return { done, open, people };
  }, [tasks, archive, from, to]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-label="Прошлая неделя"
          onClick={() => setOffset((value) => value - 1)}
        >
          <ChevronLeft size={16} strokeWidth={2.5} />
        </Button>
        <h2 className="min-w-[10rem] text-center text-[17px] font-bold tracking-tight">
          {periodLabel(start)}
        </h2>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-label="Следующая неделя"
          disabled={offset >= 0}
          onClick={() => setOffset((value) => Math.min(0, value + 1))}
        >
          <ChevronRight size={16} strokeWidth={2.5} />
        </Button>
        {offset !== 0 && (
          <Button type="button" variant="ghost" size="sm" onClick={() => setOffset(0)}>
            Эта неделя
          </Button>
        )}
      </div>

      {done.length + open.length === 0 ? (
        <EmptyState
          title="За эту неделю пусто"
          note="Закрытых задач нет, и ни один срок не прошёл мимо."
        />
      ) : (
        <>
          <ul className="flex flex-wrap gap-2" aria-label="Кто что сделал">
            {people.map(([name, count]) => (
              <li
                key={name}
                className="bg-background shadow-card flex items-center gap-2 rounded-xl py-2 pr-3 pl-2"
              >
                {name !== NOBODY && <PersonChip name={name} />}
                <span className="text-sm font-semibold">{name}</span>
                {count.done > 0 && (
                  <Badge tone="success" className="tabular-nums">
                    <Check size={13} strokeWidth={3} />
                    <span className="sr-only">Выполнено:</span>
                    {count.done}
                  </Badge>
                )}
                {count.open > 0 && (
                  <Badge tone="warning" className="tabular-nums">
                    <Clock size={13} strokeWidth={2.5} />
                    <span className="sr-only">Не выполнено:</span>
                    {count.open}
                  </Badge>
                )}
              </li>
            ))}
          </ul>

          {done.length > 0 && (
            <div>
              <SectionTitle
                title="Выполнено"
                count={done.length}
                hint="Вместе с архивом: принятые «Проверено» и закрытые больше трёх дней назад."
              />
              <List>{done.map(renderRow)}</List>
            </div>
          )}

          {open.length > 0 && (
            <div>
              <SectionTitle
                title="Не выполнено"
                count={open.length}
                tone="danger"
                hint="Открытые задачи со сроком до конца этой недели."
              />
              <List>{open.map(renderRow)}</List>
            </div>
          )}
        </>
      )}
    </div>
  );
}
