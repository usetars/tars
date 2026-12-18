import type { ReactNode } from 'react';

/**
 * A titled block of the Extensions page (design/settings-1812/c6-extensions.pen): a 13px grey title, an optional
 * count beside it and an optional control at its right, over one card whose rows are 52 tall. `error` draws the
 * card's border in the danger tone, as frames 6.09 and 6.10 do.
 */
export const ExtensionsBlock = ({
  title,
  count,
  right,
  error = false,
  children,
}: {
  title: string;
  count?: ReactNode;
  right?: ReactNode;
  error?: boolean;
  children: ReactNode;
}) => (
  <section data-extensions-block={title} className="flex flex-col gap-2">
    <div className="flex items-center gap-2 min-h-[26px]">
      <h3 className="text-[13px] text-text-secondary">{title}</h3>
      {count !== undefined && <span className="font-mono text-[11px] text-muted-foreground">{count}</span>}
      {right && <div className="ml-auto flex items-center gap-2">{right}</div>}
    </div>
    <div className={`flex flex-col border bg-card divide-y divide-border ${error ? 'border-danger/40' : 'border-border'}`}>
      {children}
    </div>
  </section>
);

/** One row of a block: a lead mark, the label with at most one value under it, and the controls at the right. */
export const ExtensionsRow = ({
  label,
  value,
  lead,
  right,
  strong = false,
}: {
  label: ReactNode;
  value?: ReactNode;
  lead?: ReactNode;
  right?: ReactNode;
  strong?: boolean;
}) => (
  <div data-extensions-row className="h-[52px] shrink-0 px-4 flex items-center gap-3">
    {lead && <div className="shrink-0 flex items-center">{lead}</div>}
    <div className="min-w-0 flex-1">
      <p className={`text-[12.5px] leading-tight text-foreground truncate ${strong ? 'font-semibold' : ''}`}>{label}</p>
      {value && <div className="mt-1 font-mono text-[10.5px] leading-tight text-muted-foreground truncate">{value}</div>}
    </div>
    {right && <div className="shrink-0 flex items-center gap-3">{right}</div>}
  </div>
);
