import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { computeVariableRowWindow } from '../midi/timelineView';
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
const EMPTY_ROW_ESTIMATE_PX = 62;
const LOADED_ROW_ESTIMATE_PX = 250;
const GRID_GAP_PX = 12;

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
  activeTrackMap: Map<number, number>;
  masterLoopTracksLimit: number | null;
  masterLoopActive: boolean;
  onSelectFilter: (filter: SlotFilter) => void;
  onLoadFiles: (slotIndex: number, files: FileList | File[]) => void;
  onLoadPreset: (slotIndex: number, presetId: string) => void;
  onUpdate: (slotIndex: number, patch: Partial<MidiSlotConfig>) => void;
  onUnmuteAll: () => void;
  onClear: (slotIndex: number) => void;
  onMove: (slotIndex: number, direction: -1 | 1) => void;
  onSplit: (slotIndex: number, splitBeat: number) => void;
}

export const SlotRack = memo(function SlotRack({
  slots,
  slotFilter,
  loadedCount,
  mergeMode,
  anySoloActive,
  activeTrackMap,
  masterLoopTracksLimit,
  masterLoopActive,
  onSelectFilter,
  onLoadFiles,
  onLoadPreset,
  onUpdate,
  onUnmuteAll,
  onClear,
  onMove,
  onSplit,
}: SlotRackProps) {
  const gridContainerRef = useRef<HTMLDivElement>(null);
  const [viewportMetrics, setViewportMetrics] = useState<{
    topInViewport: number;
    viewportHeight: number;
    cols: number;
  }>(() => ({
    topInViewport: 0,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 900,
    cols: typeof window !== 'undefined' && window.innerWidth >= 1280 ? 2 : 1,
  }));

  const isVirtualizedAll = slotFilter === 'all';

  useEffect(() => {
    if (!isVirtualizedAll) return;

    let rafId: number | null = null;
    const measure = () => {
      rafId = null;
      const rect = gridContainerRef.current?.getBoundingClientRect();
      const topInViewport = rect ? rect.top : 0;
      const viewportHeight = window.innerHeight || 900;
      const cols = window.innerWidth >= 1280 ? 2 : 1;
      setViewportMetrics((prev) =>
        Math.abs(prev.topInViewport - topInViewport) < 40 &&
        prev.viewportHeight === viewportHeight &&
        prev.cols === cols
          ? prev
          : { topInViewport, viewportHeight, cols }
      );
    };

    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(measure);
    };

    measure();
    window.addEventListener('scroll', scheduleMeasure, { passive: true });
    window.addEventListener('resize', scheduleMeasure, { passive: true });
    return () => {
      window.removeEventListener('scroll', scheduleMeasure);
      window.removeEventListener('resize', scheduleMeasure);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [isVirtualizedAll]);

  const { bankLoadedCounts, mutedSlots } = useMemo(() => {
    const counts = new Int32Array(BANK_TABS.length);
    const muted: MidiSlotConfig[] = [];
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s || s.parsed === null) continue;
      const bankIdx = Math.floor(i / BANK_SIZE);
      if (bankIdx < counts.length) {
        counts[bankIdx]++;
      }
      if (s.muted) {
        muted.push(s);
      }
    }
    return { bankLoadedCounts: counts, mutedSlots: muted };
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

  const { renderedEntries, topPaddingPx, bottomPaddingPx } = useMemo(() => {
    if (!isVirtualizedAll || visibleEntries.length <= 60) {
      return {
        renderedEntries: visibleEntries,
        topPaddingPx: 0,
        bottomPaddingPx: 0,
      };
    }

    const cols = viewportMetrics.cols;
    const rowCount = Math.ceil(visibleEntries.length / cols);
    const rowHeights = new Float64Array(rowCount);
    for (let r = 0; r < rowCount; r++) {
      let hasLoaded = false;
      for (let c = 0; c < cols; c++) {
        const entry = visibleEntries[r * cols + c];
        if (entry && entry.slot.parsed !== null) {
          hasLoaded = true;
          break;
        }
      }
      rowHeights[r] = hasLoaded ? LOADED_ROW_ESTIMATE_PX : EMPTY_ROW_ESTIMATE_PX;
    }

    const win = computeVariableRowWindow({
      rowHeights,
      gapPx: GRID_GAP_PX,
      containerTopInViewport: viewportMetrics.topInViewport,
      viewportHeight: viewportMetrics.viewportHeight,
      overscanPx: 750,
    });

    const startIdx = win.startRow * cols;
    const endIdx = Math.min(visibleEntries.length, (win.endRow + 1) * cols);
    return {
      renderedEntries: visibleEntries.slice(startIdx, endIdx),
      topPaddingPx: win.topPaddingPx,
      bottomPaddingPx: win.bottomPaddingPx,
    };
  }, [isVirtualizedAll, visibleEntries, viewportMetrics]);

  return (
    <section id="slots" aria-label="1,000 MIDI Input Slots">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-sm font-semibold text-[#111827]">
              Input Slots (001–1000)
            </h2>
            {mutedSlots.length > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded border border-amber-300 bg-amber-50 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-900">
                <span>
                  {mutedSlots.length === 1
                    ? `1 muted MIDI: Slot ${String(mutedSlots[0].id).padStart(3, '0')}`
                    : `${mutedSlots.length} muted MIDIs`}
                </span>
                <button
                  type="button"
                  onClick={onUnmuteAll}
                  className="underline hover:no-underline font-sans font-semibold"
                >
                  {mutedSlots.length === 1 ? 'Unmute' : 'Unmute All'}
                </button>
              </span>
            )}
          </div>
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
            const isSelected = slotFilter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                aria-pressed={isSelected}
                onClick={() => onSelectFilter(tab.key)}
                className={`rounded px-2 py-1 font-mono text-[11px] font-medium transition-colors whitespace-nowrap tabular-nums ${
                  isSelected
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

      <div ref={gridContainerRef}>
        {topPaddingPx > 0 && <div style={{ height: `${topPaddingPx}px` }} aria-hidden="true" />}
        <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-2">
          {renderedEntries.map(({ slot, index }) => {
            const trackNum = activeTrackMap.get(slot.id) ?? null;
            const isMutedSlot = anySoloActive ? !slot.solo : slot.muted;
            const hasTrackLimit = masterLoopTracksLimit !== null && masterLoopTracksLimit >= 1;
            const isIncludedInMasterLoop =
              trackNum !== null &&
              !isMutedSlot &&
              (masterLoopActive || hasTrackLimit) &&
              (hasTrackLimit ? trackNum <= masterLoopTracksLimit! : true);
            const isExcludedFromMasterLoop =
              trackNum !== null &&
              !isMutedSlot &&
              hasTrackLimit &&
              trackNum > masterLoopTracksLimit!;

            return (
              <SlotCard
                key={slot.id}
                slot={slot}
                index={index}
                totalSlots={slots.length}
                mergeMode={mergeMode}
                anySoloActive={anySoloActive}
                activeTrackNumber={trackNum}
                isIncludedInMasterLoop={isIncludedInMasterLoop}
                isExcludedFromMasterLoop={isExcludedFromMasterLoop}
                onLoadFiles={onLoadFiles}
                onLoadPreset={onLoadPreset}
                onUpdate={onUpdate}
                onClear={onClear}
                onMove={onMove}
                onSplit={onSplit}
              />
            );
          })}
        </div>
        {bottomPaddingPx > 0 && <div style={{ height: `${bottomPaddingPx}px` }} aria-hidden="true" />}
      </div>

      {slotFilter === 'loaded' && loadedCount === 0 && (
        <div className="rounded-md border border-[#DFE3EA] bg-white px-4 py-8 text-center text-xs text-[#6B7280]">
          No slots loaded yet. Switch to 001–100 or click Load 4-Part Demo above.
        </div>
      )}
    </section>
  );
});
