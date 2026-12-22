import { useDisabledReason, type DisabledReason } from '@/components/ui/Tooltip';

interface ToggleProps {
  enabled: boolean;
  onChange: () => void;
  disabled?: boolean;
  /** What the switch turns on, for assistive technology: the words beside it are not its label. */
  label?: string;
  /** Why it is greyed, said in a tooltip (ui/Tooltip). */
  disabledReason?: DisabledReason;
}

/** Square switch, 46 by 26 with an 18 knob (`toggle` in `B · pieces`): the accent
 *  when on, the raised surface in the strong line when off. */
export function Toggle({ enabled, onChange, disabled, label, disabledReason }: ToggleProps) {
  const { control, tip } = useDisabledReason<HTMLButtonElement, { disabled?: boolean; onClick: () => void }>({ disabled, onClick: onChange }, disabledReason);
  return (
    <>
      <button
        role="switch"
        aria-checked={enabled}
        aria-label={label}
        className={`w-[46px] h-[26px] border transition-colors relative shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:cursor-not-allowed ${
          enabled ? 'bg-primary border-primary' : 'bg-secondary border-border-accent'
        }`}
        {...control}
      >
        <span
          className={`block w-[18px] h-[18px] transition-all absolute top-[3px] ${
            enabled ? 'bg-knob left-[23px]' : 'bg-text-muted left-[3px]'
          }`}
        />
      </button>
      {tip}
    </>
  );
}
