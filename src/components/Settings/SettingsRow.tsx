import { useContext, type ReactNode } from 'react';
import { OnPage } from './SettingsCard';

interface SettingsRowProps {
  label: ReactNode;
  description?: ReactNode;
  /**
   * The row's control. It gets the 300px trailing column - pass
   * `width="control"` on a ui/Field so the field fills it exactly, or drop a
   * 26/32px button or a Toggle in and it sits flush to the right edge.
   */
  control?: ReactNode;
  /**
   * Second control, pinned to the last 30px of the column (a Toggle beside an
   * input). Adding one shrinks `control` rather than widening the row.
   */
  secondaryControl?: ReactNode;
  /** A description that must be read whole: it wraps, 560 wide as the frames
   *  set their hints, and the row grows with it instead of cutting it. */
  wrap?: boolean;
  /** A control column for an address and its copy (Settings, Hermes, Gateways): 358px, 458 from 1280 wide, as the
   *  frames set it at the narrowest window and at 1440. */
  wide?: boolean;
  /** A row of a list, a skill's agent, a tool server, a rule (15.187, 15.188): 52 high, its name at 15. On the page only. */
  list?: boolean;
  className?: string;
}

/**
 * One row inside a `<SettingsCard>`.
 *
 * Fixed 52px (the page type of 18 December) so a sub-page reads as an even stack whatever the copy does, 16px
 * of padding on both inside edges, and a 300px control column ending 16px
 * inside the card's right border - the trailing edge every settings frame lines
 * its inputs up on. The description is a single muted line under the label; it
 * truncates rather than growing the row.
 *
 * In a tab's block (OnPage, design/b/settings.pen): 68 high under its hairline, the label at 16, whole, and a control as
 * wide as itself, two thirds of the row at most.
 */
export const SettingsRow = ({
  label,
  description,
  control,
  secondaryControl,
  wrap = false,
  wide = false,
  list = false,
  className = '',
}: SettingsRowProps) => useContext(OnPage) ? (
  <div data-settings-row className={`${list ? 'min-h-[52px] py-2 gap-3.5' : 'min-h-[68px] py-3.5 gap-4'} shrink-0 flex items-center border-t border-border ${className}`}>
    <div className="min-w-0 flex-1 flex flex-col gap-[5px]">
      <p data-settings-label className={`${list ? 'text-[15px]' : 'text-[16px]'} font-medium leading-[1.45] text-foreground break-words`}>{label}</p>
      {description && <p data-settings-hint className="text-[13.5px] leading-[1.45] text-muted-foreground break-words">{description}</p>}
    </div>
    {control && <div className={`${wide ? 'w-[358px] xl:w-[458px]' : ''} max-w-[65%] shrink-0 flex items-center justify-end`}>{control}</div>}
    {secondaryControl && <div className="shrink-0 flex items-center">{secondaryControl}</div>}
  </div>
) : (
  // The data hooks let a spec read a sub-page as rows, whatever its section.
  <div data-settings-row className={`${wrap ? 'min-h-[52px] py-[9px]' : 'h-[52px]'} shrink-0 px-4 flex items-center gap-4 ${className}`}>
    <div className="min-w-0 flex-1">
      <p data-settings-label className="text-[12.5px] leading-tight text-foreground truncate">{label}</p>
      {description && (
        <p data-settings-hint className={`mt-0.5 text-[11px] leading-tight text-muted-foreground ${wrap ? 'max-w-[560px]' : 'truncate'}`}>{description}</p>
      )}
    </div>

    {(control || secondaryControl) && (
      <div className={`${wide ? 'w-[358px] xl:w-[458px]' : 'w-[300px]'} shrink-0 flex items-center justify-end gap-2`}>
        {control && <div className="min-w-0 flex-1 flex items-center justify-end">{control}</div>}
        {secondaryControl && (
          <div className="w-[30px] shrink-0 flex items-center justify-end">{secondaryControl}</div>
        )}
      </div>
    )}
  </div>
);
