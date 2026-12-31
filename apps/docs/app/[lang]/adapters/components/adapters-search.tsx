import { IconMagnifyingGlass } from "@vercel/geistdocs/assets/icons/icon-magnifying-glass";
import { FILTER_RESULTS_ID } from "./filter-tabs";

interface AdaptersSearchProps {
  onSearch: (query: string) => void;
  query: string;
}

export const AdaptersSearch = ({ onSearch, query }: AdaptersSearchProps) => (
  <div className="relative min-w-0 flex-1 md:w-60 lg:w-72">
    <IconMagnifyingGlass
      aria-hidden
      className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-gray-900"
      size={16}
    />
    <input
      aria-controls={FILTER_RESULTS_ID}
      aria-label="Search adapters"
      className="h-10 w-full rounded-full border border-gray-alpha-400 bg-background-100 pr-1 pl-9 text-base placeholder:text-gray-900 hover:border-gray-600 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 max-sm:placeholder:text-sm sm:pr-4 sm:pl-10 md:text-sm"
      onChange={(event) => onSearch(event.target.value)}
      placeholder="Search adapters…"
      type="search"
      value={query}
    />
  </div>
);
