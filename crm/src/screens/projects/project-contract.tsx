import { useState } from "react";
import { ApiError } from "@/api/client";
import { updateProject, type Project } from "@/api/projects";
import { MarkButton } from "@/components/mark-button";
import { Badge, ErrorNote } from "@/components/ui";
import { formatDate } from "@/lib/dates";

/**
 * Подписан ли договор. Отметка сохраняется сама, как оплата этапа: общий «Сохранить» её не
 * касается. От даты договора она отдельно: договор датируют и отправляют раньше, чем он
 * вернётся подписанным, а следят именно за этим.
 */
export function ProjectContract({
  project,
  onChanged,
}: {
  project: Pick<Project, "id" | "contractSignedAt">;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signed = project.contractSignedAt ?? null;

  async function toggle() {
    setError(null);
    setBusy(true);
    try {
      await updateProject(project.id, {
        contractSignedAt: signed ? null : new Date().toISOString(),
      });
      onChanged();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Не удалось сохранить");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <span className="flex items-center gap-2 text-sm font-bold">
          Договор
          <Badge tone={signed ? "success" : "warning"}>
            {signed ? `подписан ${formatDate(signed)}` : "не подписан"}
          </Badge>
        </span>
        <MarkButton
          on={signed !== null}
          label="Договор подписан"
          disabled={busy}
          onToggle={() => void toggle()}
        />
      </div>
      {error && (
        <div className="mt-2">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
    </div>
  );
}
