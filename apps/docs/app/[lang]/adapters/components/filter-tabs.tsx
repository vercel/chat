import type { AdapterType } from "@chat-adapter/catalog";

export type FilterTab = "all" | AdapterType;
export const FILTER_RESULTS_ID = "adapters-results";

const filters = [
  { value: "all", label: "All" },
  { value: "platform", label: "Platform" },
  { value: "state", label: "State" },
] as const;

interface FilterTabsProps {
  activeTab: FilterTab;
  onTabChange: (tab: FilterTab) => void;
}

export const FilterTabs = ({ activeTab, onTabChange }: FilterTabsProps) => (
  <fieldset className="flex gap-1 sm:gap-2">
    <legend className="sr-only">Filter by adapter type</legend>
    {filters.map(({ value, label }) => (
      <button
        aria-controls={FILTER_RESULTS_ID}
        aria-pressed={activeTab === value}
        className="h-10 cursor-pointer rounded-full px-3 font-medium text-gray-900 text-sm transition-colors hover:bg-gray-alpha-100 hover:text-gray-1000 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 aria-pressed:bg-gray-alpha-200 aria-pressed:text-gray-1000 sm:px-4"
        key={value}
        onClick={() => onTabChange(value)}
        type="button"
      >
        {label}
      </button>
    ))}
  </fieldset>
);
