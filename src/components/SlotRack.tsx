import { memo, useMemo } from 'react';
import { MergeMode, MidiSlotConfig } from '../midi/types';
import { SlotCard } from './SlotCard';

export type SlotFilter =
  | 'all'
  | 'loaded'
  | '1-100'
  | '101-200'
  | '201-300'
  | '301-400'
  | '401-500'
  | '501-600'
  | '601-700'
  | '701-800'
  | '801-900'
  | '901-1000';

const BANK_SIZE = 100;

const BANK_TABS: Array<{ key: Exclude<SlotFilter, 'all' | 'loaded'>; start: number; end: number; label: string }> = [
  { key: '1-100', start: 1, end: 100, label: '001–100' },
  { key: '101-200', start: 101, end: 200, label: '101–200' },
  { key: '201-300', start: 201, end: 300, label: '201–300' },
  { key: '301-400', start: 301, end: 400, label: '301–400' },
  { key: '401-500', start: 401, end: 500, label: '401–500' },
  { key: '501-600', start: 501, end: 600, label: '501–600' },
  { key: '601-700', start: 601, end: 700, label: '601–700' },
  { key: '701-800', start: 701, end: 800, label: '701–800' },
  { key: '801-900', start: 801, end: 900, label: '801–900' },
  { key: '901-1000', start: 901, end: 1000, label: '901–1000' },
];

interface SlotRackProps {
  slots: MidiSlotConfig[];
  slotFilter: SlotFilter;
  loadedCount: number;
  mergeMode: MergeMode;
  anySoloActive: boolean;
  onSelectFilter: (filter: SlotFilter) => void;
  onLoadFiles: (slotIndex: number, files: FileList | File[]) => void;
  onLoadPreset: (slotIndex: number, presetId: string) => void;
  onUpdate: (slotIndex: number, patch: Partial<MidiSlotConfig>) => void;
  onClear: (slotIndex: number) => void;
  onMove: (slotIndex: number, direction: -1 | 1) => void;
}

export const SlotRack = memo(function SlotRack({
  slots,
  slotFilter,
  loadedCount,
  mergeMode,
  anySoloActive,
  onSelectFilter,
  onLoadFiles,
  onLoadPreset,
  onUpdate,
  onClear,
  onMove,
}: SlotRackProps) {
  const bankLoadedCounts = useMemo(() => {
    const counts = new Int32Array(BANK_TABS.length);
    for (let b = 0; b < BANK_TABS.length; b++) {
      const start = BANK_TABS[b].start - 1;
      let c = 0;
      for (let i = start; i < start + BANK_SIZE; i++) {
        if (slots[i]?.parsed !== null) c++;
      }
      counts[b] = c;
    }
    return counts;
  }, [slots]);

  const visibleEntries = useMemo(() => {
    const entries: Array<{ slot: MidiSlotConfig; index: number }> = [];
    if (slotFilter === 'all') {
      for (let i = 0; i < slots.length; i++) {
        entries.push({ slot: slots[i], index: i });
      }
    } else if (slotFilter === 'loaded') {
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i];
        if (s.parsed !== null || s.error !== null || s.scanProgress != null) {
          entries.push({ slot: s, index: i });
        }
      }
    } else {
      const activeBank = BANK_TABS.find((b) => b.key === slotFilter) ?? BANK_TABS[0];
      for (let i = activeBank.start - 1; i < activeBank.end; i++) {
        entries.push({ slot: slots[i], index: i });
      }
    }
    return entries;
  }, [slots, slotFilter]);

  return (
    <section id="slots" aria-label="1,000 MIDI Input Slots">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-sm font-semibold text-[#111827]">
            Input Slots (001–1000)
          </h2>
          <span className="text-xs text-[#6B7280]">
            Drag and drop up to 1,000 .mid files onto any slot across 10 banks
          </span>
        </div>

        <div
          className="flex flex-wrap items-center gap-1 rounded bg-[#E5E7EB]/70 p-1"
          role="group"
          aria-label="Filter MIDI slots"
        >
          <button
            type="button"
            aria-pressed={slotFilter === 'all'}
            onClick={() => onSelectFilter('all')}
            className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
              slotFilter === 'all'
                ? 'bg-white text-[#111827] shadow-xs'
                : 'text-[#4B5563] hover:text-[#111827]'
            }`}
          >
            All Slots
          </button>
          <button
            type="button"
            aria-pressed={slotFilter === 'loaded'}
            onClick={() => onSelectFilter('loaded')}
            className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
              slotFilter === 'loaded'
                ? 'bg-white text-[#111827] shadow-xs'
                : 'text-[#4B5563] hover:text-[#111827]'
            }`}
          >
            {`Loaded (${loadedCount})`}
          </button>
          {BANK_TABS.map((tab, bIdx) => {
            const bankLoaded = bankLoadedCounts[bIdx];
            return (
              <button
                key={tab.key}
                type="button"
                aria-pressed={slotFilter === tab.key}
                onClick={() => onSelectFilter(tab.key)}
                className={`rounded px-2 py-1 font-mono text-[11px] font-medium transition-colors whitespace-nowrap tabular-nums ${
                  slotFilter === tab.key
                    ? 'bg-white text-[#111827] shadow-xs'
                    : 'text-[#4B5563] hover:text-[#111827]'
                }`}
              >
                {bankLoaded > 0 ? `${tab.label} (${bankLoaded})` : tab.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-2">
        {visibleEntries.map(({ slot, index }) => (
          <SlotCard
            key={slot.id}
            slot={slot}
            index={index}
            totalSlots={slots.length}
            mergeMode={mergeMode}
            anySoloActive={anySoloActive}
            onLoadFiles={onLoadFiles}
            onLoadPreset={onLoadPreset}
            onUpdate={onUpdate}
            onClear={onClear}
            onMove={onMove}
          />
        ))}
      </div>

      {slotFilter === 'loaded' && loadedCount === 0 && (
        <div className="rounded-md border border-[#DFE3EA] bg-white px-4 py-8 text-center text-xs text-[#6B7280]">
          No slots loaded yet. Switch to 001–100 or click Load 4-Part Demo above.
        </div>
      )}
    </section>
  );
});
