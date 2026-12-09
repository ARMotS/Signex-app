import type { ReactNode } from "react";

/**
 * The top of every office page, laid out as the Credits page is: title and
 * one-line description on the left, the page's own actions (`.act` buttons)
 * on the right. On a narrow window the actions wrap under the title instead
 * of squeezing it.
 */
export default function PageHeader({
  title,
  description,
  actions,
  before,
  after,
  className = "mb-6",
}: {
  title: ReactNode;
  description?: ReactNode;
  /** Buttons at the right-hand end. */
  actions?: ReactNode;
  /** Beside the title, before it (a back link, an icon). */
  before?: ReactNode;
  /** Beside the title, after it (a status badge). */
  after?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex flex-wrap items-start justify-between gap-3 ${className}`}>
      <div className="min-w-0 flex-1 basis-[16rem]">
        <div className="flex flex-wrap items-center gap-2">
          {before}
          <h1 className="font-mono text-lg font-medium text-ink-black">{title}</h1>
          {after}
        </div>
        {description && <div className="text-sm text-ink-muted mt-1">{description}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
