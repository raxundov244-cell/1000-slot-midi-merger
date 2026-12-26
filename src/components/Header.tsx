import { memo } from 'react';
import { Download } from 'lucide-react';

interface HeaderProps {
  canDownload: boolean;
  onDownload: () => void;
}

export const Header = memo(function Header({ canDownload, onDownload }: HeaderProps) {
  return (
    <header className="border-b border-[#DFE3EA] bg-white">
      <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-8 px-4 py-3.5 sm:px-6">
        <a
          href="#top"
          className="font-display text-lg font-bold tracking-tight text-[#111827] whitespace-nowrap shrink-0"
        >
          MIDI Merger
        </a>

        <nav aria-label="Workspace sections" className="hidden md:flex items-center gap-6 text-sm font-medium text-[#4B5563]">
          <a href="#timeline" className="hover:text-[#111827] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">
            Timeline
          </a>
          <a href="#slots" className="hover:text-[#111827] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">
            1,000-Slot Rack
          </a>
          <a href="#export" className="hover:text-[#111827] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">
            Export Options
          </a>
        </nav>

        <div className="shrink-0">
          <button
            type="button"
            onClick={onDownload}
            disabled={!canDownload}
            className="inline-flex items-center gap-2 rounded-md bg-[#1D4ED8] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8] disabled:cursor-not-allowed disabled:bg-[#E5E7EB] disabled:text-[#6B7280] whitespace-nowrap shrink-0"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>Merge &amp; Download</span>
          </button>
        </div>
      </div>
    </header>
  );
});
