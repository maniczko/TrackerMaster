import { PROJECT_COLOURS, PROJECT_COLOUR_NAMES } from './miniTimerModel';
import { Icon } from './icons';

type Props = {
  value: number | null;
  defaultColour?: number;
  disabled?: boolean;
  label: string;
  onChange: (colour: number | null) => void;
};

/**
 * Compact, accessible picker for the eight Quiet Precision project colour slots
 * (`--project-1`..`--project-8`) plus optional default (`null` -> `id % 8 + 1`).
 */
export default function ProjectColourPicker({ value, defaultColour, disabled, label, onChange }: Props) {
  const slots = Array.from({ length: PROJECT_COLOURS }, (_, index) => index + 1);
  return (
    <div className="project-colour-picker">
      <div className="project-colour-swatches" role="group" aria-label={label}>
        <button
          type="button"
          className="secondary project-colour-default"
          aria-pressed={value === null}
          disabled={disabled}
          onClick={() => onChange(null)}
        >
          {defaultColour ? `Domyślny (${PROJECT_COLOUR_NAMES[defaultColour - 1]})` : 'Domyślny'}
        </button>
        {slots.map(slot => {
          const selected = value === slot;
          const name = PROJECT_COLOUR_NAMES[slot - 1];
          return (
            <button
              key={slot}
              type="button"
              className="project-swatch"
              data-project-colour={slot}
              data-selected={selected || undefined}
              aria-label={`Kolor ${slot}: ${name}`}
              aria-pressed={selected}
              title={`${name} (${slot})`}
              disabled={disabled}
              onClick={() => onChange(slot)}
            >
              {selected ? <Icon name="check" /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
