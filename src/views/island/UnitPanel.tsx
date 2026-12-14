import { ArrowLeftRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

const units = {
  length: { km: 1000, mi: 1609.344, m: 1, ft: 0.3048, cm: 0.01, in: 0.0254 },
  mass: { kg: 1000, lb: 453.59237, g: 1, oz: 28.349523125 },
  temperature: { '°C': 1, '°F': 5 / 9, K: 1 },
  time: { h: 3600, min: 60, s: 1, d: 86400 },
};

type Category = keyof typeof units;
type Conversion = { category: Category; input: string; from: string; to: string };
export const defaultConversion: Conversion = { category: 'length', input: '1', from: 'km', to: 'mi' };

function offset(unit: string) {
  return unit === '°F' ? 32 : unit === 'K' ? 273.15 : 0;
}

export function unitResult(value: Conversion, target = value.to) {
  const { category, input, from } = value;
  const factors: Record<string, number> = units[category];
  if (!input.trim() || !factors[from] || !factors[target]) return '—';
  const amount = Number(input.replace(',', '.'));
  const result = (amount - offset(from)) * factors[from] / factors[target] + offset(target);
  return Number.isFinite(result) ? String(Number(result.toPrecision(6))) : '—';
}

export function unitSummary(value: Conversion) {
  return `${value.input || '—'} ${value.from} = ${unitResult(value)} ${value.to}`;
}

export function UnitPanel({ value, onChange, onTyping }: {
  value: Conversion;
  onChange: (value: Conversion) => void;
  onTyping: (typing: boolean) => void;
}) {
  const { t } = useTranslation();
  const choices = Object.keys(units[value.category]);
  const selector = (side: 'from' | 'to') => (
    <select value={value[side]} aria-label={t(`island.unitLabels.${side}`)}
      onChange={(event) => onChange({ ...value, [side]: event.target.value })}>
      {choices.map((unit) => <option key={unit}>{unit}</option>)}
    </select>
  );
  return (
    <div className="itb-units">
      <output>{unitResult(value)} <small>{value.to}</small></output>
      <div className="itb-categories">
        {(Object.keys(units) as Category[]).map((category) => (
          <button type="button" key={category} aria-pressed={category === value.category} onClick={() => {
            if (category === value.category) return;
            const options = Object.keys(units[category]);
            onChange({ ...value, category, from: options[0]!, to: options[1]! });
          }}>{t(`island.unitLabels.${category}`)}</button>
        ))}
      </div>
      <div className="itb-convert">
        <input aria-label={t('island.units')} inputMode="decimal" maxLength={14} value={value.input}
          onFocus={() => onTyping(true)} onBlur={() => onTyping(false)}
          onChange={(event) => onChange({ ...value, input: event.target.value })} />
        {selector('from')}
        <button type="button" aria-label={t('island.unitLabels.swap')}
          onClick={() => onChange({ ...value, from: value.to, to: value.from })}><ArrowLeftRight size={15} /></button>
        {selector('to')}
      </div>
      <div className="itb-results">
        {choices.filter((unit) => unit !== value.from).map((unit) => (
          <button type="button" key={unit} aria-pressed={unit === value.to} onClick={() => onChange({ ...value, to: unit })}>
            {unitResult(value, unit)} <small>{unit}</small>
          </button>
        ))}
      </div>
    </div>
  );
}
