import { Check } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * Отметка «да или нет» кнопкой в строке: оплачен, акт выставлен, договор подписан. Галочка
 * с подписью, а не голый квадрат: в ряду с датой видно, к чему она относится, и по ней
 * легко попасть пальцем.
 */
export function MarkButton({
  on,
  label,
  onToggle,
  disabled,
  title,
  className,
}: {
  on: boolean;
  label: string;
  onToggle: () => void;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      disabled={disabled}
      title={title}
      onClick={onToggle}
      className={cn(
        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-semibold whitespace-nowrap transition active:scale-[0.98] disabled:opacity-60 disabled:active:scale-100",
        on
          ? "bg-success-soft text-success"
          : "bg-field text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      <span
        className={cn(
          "flex size-4 items-center justify-center rounded-[5px] transition",
          on
            ? "bg-success text-background"
            : "ring-muted-foreground/60 ring-[1.5px] ring-inset",
        )}
      >
        {on && <Check size={11} strokeWidth={3.5} />}
      </span>
      {label}
    </button>
  );
}
