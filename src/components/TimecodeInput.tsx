import { useEffect, useRef, useState } from 'react';
import { formatClockTime, parseClockTime } from '../midi/timecode';

interface TimecodeInputProps {
  id?: string;
  value: number;
  minSec?: number;
  maxSec?: number;
  onCommit: (seconds: number) => void;
  subscribeLiveValue?: (cb: (seconds: number) => void) => () => void;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
}

export function TimecodeInput({
  id,
  value,
  minSec = 0,
  maxSec = Number.POSITIVE_INFINITY,
  onCommit,
  subscribeLiveValue,
  placeholder = '0:00',
  ariaLabel,
  disabled = false,
  className = '',
}: TimecodeInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => formatClockTime(value));
  const focusedRef = useRef(false);
  focusedRef.current = focused;

  useEffect(() => {
    if (!focused) {
      setDraft(formatClockTime(value));
    }
  }, [value, focused]);

  useEffect(() => {
    if (!subscribeLiveValue) return;
    let lastFormatted = '';
    return subscribeLiveValue((sec) => {
      if (focusedRef.current || !inputRef.current) return;
      const nextStr = formatClockTime(sec);
      if (nextStr !== lastFormatted) {
        lastFormatted = nextStr;
        inputRef.current.value = nextStr;
      }
    });
  }, [subscribeLiveValue]);

  const clampSec = (sec: number): number => {
    const hi = Number.isFinite(maxSec) ? Math.max(minSec, maxSec) : Number.POSITIVE_INFINITY;
    return Math.round(Math.max(minSec, Math.min(hi, sec)) * 100) / 100;
  };

  const commitDraft = (raw: string) => {
    const parsed = parseClockTime(raw);
    if (parsed !== null) {
      const clamped = clampSec(parsed);
      onCommit(clamped);
      setDraft(formatClockTime(clamped));
    } else {
      setDraft(formatClockTime(value));
    }
  };

  return (
    <input
      ref={inputRef}
      id={id}
      type="text"
      inputMode="decimal"
      disabled={disabled}
      aria-label={ariaLabel}
      placeholder={placeholder}
      title="Enter time as M:SS, MM:SS, H:MM:SS, or seconds (e.g. 8:18 or 10:55)"
      value={focused ? draft : formatClockTime(value)}
      onFocus={(e) => {
        setFocused(true);
        setDraft(e.currentTarget.value || formatClockTime(value));
        e.currentTarget.select();
      }}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        if (/:\d{2}(\.\d+)?$/.test(next.trim())) {
          const parsed = parseClockTime(next);
          if (parsed !== null) {
            onCommit(clampSec(parsed));
          }
        }
      }}
      onBlur={() => {
        setFocused(false);
        commitDraft(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitDraft(draft);
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setDraft(formatClockTime(value));
          setFocused(false);
          e.currentTarget.blur();
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const step = e.shiftKey ? 0.1 : 1;
          const base = parseClockTime(draft) ?? value;
          const next = clampSec(base + (e.key === 'ArrowUp' ? step : -step));
          setDraft(formatClockTime(next));
          onCommit(next);
        }
      }}
      className={className}
    />
  );
}
