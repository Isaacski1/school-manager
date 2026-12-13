import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight, X } from "lucide-react";
import { fromISODate, isWithinRange, toISODate } from "../../services/dateInput";

export interface DatePickerProps {
  /** Controlled value in the existing YYYY-MM-DD format ("" for empty). */
  value: string;
  /** Emits the next YYYY-MM-DD value ("" when cleared). */
  onChange: (value: string) => void;
  /** Minimum allowed date (YYYY-MM-DD), inclusive. */
  min?: string;
  /** Maximum allowed date (YYYY-MM-DD), inclusive. */
  max?: string;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** Classes applied to the text input. */
  className?: string;
  /** Inline styles applied to the text input. */
  inputStyle?: React.CSSProperties;
  /** Inline styles applied to the wrapper element. */
  style?: React.CSSProperties;
  id?: string;
  name?: string;
  ariaLabel?: string;
}

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const pad = (n: number) => String(n).padStart(2, "0");
const daysInMonth = (year: number, month: number) => new Date(year, month, 0).getDate();

const toISO = (year: number, month: number, day: number) =>
  `${year}-${pad(month)}-${pad(day)}`;

export default function DatePicker({
  value,
  onChange,
  min,
  max,
  required = false,
  disabled = false,
  placeholder = "DD/MM/YYYY",
  className = "",
  inputStyle,
  style,
  id,
  name,
  ariaLabel,
}: DatePickerProps) {
  const [text, setText] = useState<string>(() => fromISODate(value));
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [viewDate, setViewDate] = useState<Date>(() => {
    const base = value ? new Date(value + "T00:00:00") : new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const wrapperRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  // Keep the visible text in sync with the controlled value.
  useEffect(() => {
    setText(fromISODate(value));
    setError(null);
  }, [value]);

  const reposition = useCallback(() => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(300, window.innerWidth - 16);
    let left = rect.left;
    if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
    if (left < 8) left = 8;
    setCoords({ left, top: rect.bottom + 6 });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
    const onScroll = () => reposition();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || wrapperRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        inputRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const handleTextChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setText(raw);
    if (raw.trim() === "") {
      setError(null);
      onChange("");
      return;
    }
    const iso = toISODate(raw);
    if (iso && isWithinRange(iso, min, max)) {
      setError(null);
      onChange(iso);
    }
  };

  const handleBlur = () => {
    if (text.trim() === "") {
      setError(null);
      return;
    }
    const iso = toISODate(text);
    if (!iso || !isWithinRange(iso, min, max)) {
      setError("Enter a valid date as DD/MM/YYYY");
    } else {
      setError(null);
    }
  };

  const openCalendar = () => {
    if (disabled) return;
    if (!open) {
      const base = value ? new Date(value + "T00:00:00") : new Date();
      setViewDate(new Date(base.getFullYear(), base.getMonth(), 1));
    }
    setOpen((o) => !o);
  };

  const selectDay = (year: number, month: number, day: number) => {
    const iso = toISO(year, month, day);
    if (!isWithinRange(iso, min, max)) return;
    onChange(iso);
    setText(fromISODate(iso));
    setError(null);
    setOpen(false);
    inputRef.current?.focus();
  };

  const clearValue = () => {
    onChange("");
    setText("");
    setError(null);
    setOpen(false);
    inputRef.current?.focus();
  };

  const selectToday = () => {
    const now = new Date();
    selectDay(now.getFullYear(), now.getMonth() + 1, now.getDate());
  };

  const year = viewDate.getFullYear();
  const month = viewDate.getMonth();
  const startWeekday = new Date(year, month, 1).getDay();
  const totalDays = daysInMonth(year, month + 1);
  const cells: (number | null)[] = [];
  for (let i = 0; i < startWeekday; i += 1) cells.push(null);
  for (let d = 1; d <= totalDays; d += 1) cells.push(d);

  const inputClasses = `w-full rounded-xl border bg-white px-3 py-2.5 text-sm text-slate-800 outline-none transition focus:ring-2 focus:ring-emerald-200 disabled:cursor-not-allowed disabled:bg-slate-100 ${
    error ? "border-rose-300" : "border-slate-200"
  } ${className}`;

  return (
    <div ref={wrapperRef} className="relative w-full" style={style}>
      <div className="relative">
        <input
          ref={inputRef}
          id={id}
          name={name}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={text}
          placeholder={placeholder}
          required={required}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-invalid={error ? true : undefined}
          onChange={handleTextChange}
          onBlur={handleBlur}
          style={inputStyle}
          className={`${inputClasses} pr-10`}
        />
        <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
          {text && !disabled && (
            <button
              type="button"
              onClick={clearValue}
              aria-label={ariaLabel ? `Clear ${ariaLabel}` : "Clear date"}
              className="rounded-md p-1 text-slate-400 hover:text-rose-600"
            >
              <X size={16} />
            </button>
          )}
          <button
            type="button"
            onClick={openCalendar}
            disabled={disabled}
            aria-label={ariaLabel ? `${ariaLabel} (open calendar)` : "Open calendar"}
            className="rounded-md p-1 text-slate-400 hover:text-emerald-600 disabled:cursor-not-allowed"
          >
            <CalendarIcon size={18} />
          </button>
        </div>
      </div>
      {error && (
        <p className="mt-1 text-[11px] font-medium text-rose-600" role="alert">
          {error}
        </p>
      )}
      {open &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Choose date"
            className="fixed z-[9999] w-[300px] max-w-[calc(100vw-16px)] rounded-2xl border border-slate-200 bg-white p-3 shadow-xl"
            style={{ left: coords.left, top: coords.top }}
          >
            <div className="mb-2 flex items-center justify-between">
              <button
                type="button"
                aria-label="Previous month"
                onClick={() => setViewDate(new Date(year, month - 1, 1))}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100"
              >
                <ChevronLeft size={18} />
              </button>
              <div className="text-sm font-semibold text-slate-800">
                {viewDate.toLocaleDateString("en-GB", { month: "long", year: "numeric" })}
              </div>
              <button
                type="button"
                aria-label="Next month"
                onClick={() => setViewDate(new Date(year, month + 1, 1))}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100"
              >
                <ChevronRight size={18} />
              </button>
            </div>
            <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-bold uppercase text-slate-400">
              {WEEKDAYS.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <div className="mt-1 grid grid-cols-7 gap-1">
              {cells.map((d, idx) => {
                if (d === null) return <div key={`b-${idx}`} />;
                const iso = toISO(year, month + 1, d);
                const disabledDay = !isWithinRange(iso, min, max);
                const isSelected = value === iso;
                return (
                  <button
                    key={iso}
                    type="button"
                    disabled={disabledDay}
                    aria-label={iso}
                    aria-pressed={isSelected}
                    onClick={() => selectDay(year, month + 1, d)}
                    className={`rounded-md py-1.5 text-xs font-medium transition ${
                      isSelected
                        ? "bg-emerald-600 text-white"
                        : disabledDay
                          ? "cursor-not-allowed text-slate-300"
                          : "text-slate-700 hover:bg-emerald-50"
                    }`}
                  >
                    {d}
                  </button>
                );
              })}
            </div>
            <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-2">
              <button
                type="button"
                onClick={clearValue}
                disabled={disabled || !value}
                className="rounded-md px-2 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:text-slate-300"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={selectToday}
                disabled={disabled}
                className="rounded-md px-2 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:text-slate-300"
              >
                Today
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}