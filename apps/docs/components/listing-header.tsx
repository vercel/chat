interface ListingHeaderProps {
  description: string;
  title: string;
}

export function ListingHeader({ description, title }: ListingHeaderProps) {
  return (
    <header className="mt-(--fd-nav-height) space-y-4 pt-16 pb-10 sm:pt-24 sm:pb-14">
      <h1 className="text-balance text-heading-40 sm:text-heading-48">
        {title}
      </h1>
      <p className="max-w-md text-balance text-base text-gray-900 leading-[1.55] max-[360px]:text-sm sm:text-lg">
        {description}
      </p>
    </header>
  );
}
