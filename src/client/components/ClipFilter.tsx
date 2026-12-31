import { useRef, useState, type PointerEvent } from 'react';

const options = [['all', '全部'], ['text', '文本'], ['image', '图片'], ['file', '文件']] as const;
export type FilterKind = (typeof options)[number][0];
const optionCount = options.length;

export function ClipFilter({ value, onChange }: { value: FilterKind; onChange: (kind: FilterKind) => void }) {
  const group = useRef<HTMLDivElement>(null);
  const startX = useRef(0);
  const [position, setPosition] = useState<number | null>(null);
  const selected = options.findIndex(([kind]) => kind === value);

  function offset(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return Math.min(optionCount - 1, Math.max(0, optionCount * (event.clientX - rect.left) / rect.width - 0.5));
  }

  function choose(index: number) {
    group.current?.querySelectorAll('button')[index]?.focus({ preventScroll: true });
    if (index !== selected) onChange(options[index]![0]);
  }

  return (
    <div ref={group} role="radiogroup" aria-label="类型筛选"
      className={position === null ? 'filter-tabs' : 'filter-tabs sliding'}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        startX.current = event.clientX;
      }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        if (position !== null || Math.abs(event.clientX - startX.current) > 3) setPosition(offset(event));
      }}
      onPointerUp={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) choose(Math.round(offset(event)));
        setPosition(null);
      }}
      onLostPointerCapture={() => setPosition(null)}
      onKeyDown={event => {
        const next = { ArrowLeft: (selected + optionCount - 1) % optionCount, ArrowUp: (selected + optionCount - 1) % optionCount,
          ArrowRight: (selected + 1) % optionCount, ArrowDown: (selected + 1) % optionCount, Home: 0, End: optionCount - 1 };
        if (!Object.hasOwn(next, event.key)) return;
        event.preventDefault();
        choose(next[event.key as keyof typeof next]);
      }}>
      <span className="lens" aria-hidden="true" style={{ transform: `translateX(${100 * (position ?? selected)}%)` }} />
      {options.map(([kind, label], index) => (
        <button type="button" key={kind} role="radio" aria-checked={value === kind}
          tabIndex={value === kind ? 0 : -1} onClick={() => choose(index)}>{label}</button>
      ))}
    </div>
  );
}
