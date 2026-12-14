import { listAdapters } from "@chat-adapter/catalog";
import type { Metadata } from "next";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { ListingContainer } from "@/components/listing-container";
import { ListingHeader } from "@/components/listing-header";
import {
  ADAPTERS_LISTING_DESCRIPTION,
  getAdaptersListingJsonLd,
} from "@/lib/geistdocs/adapter-jsonld";
import { AdaptersGrid } from "../components/adapters-grid";

export const metadata: Metadata = {
  title: "Adapters",
  description: ADAPTERS_LISTING_DESCRIPTION,
  openGraph: {
    title: "Adapters",
    images: "/opengraph-image.png",
  },
  twitter: {
    card: "summary_large_image",
  },
};

const adapters = listAdapters().map((adapter) => ({
  description: adapter.description,
  group: adapter.group,
  icon: adapter.icon,
  name: adapter.name,
  packageName: adapter.packageName,
  slug: adapter.slug,
  type: adapter.type,
}));

const jsonLd = getAdaptersListingJsonLd(adapters);

const AdaptersPage = () => (
  <ListingContainer>
    <JsonLd data={jsonLd} />
    <ListingHeader
      description="Connect your bot to messaging platforms and choose where to store its state."
      title="Adapters"
    />
    <div className="tracking-[-0.012em]">
      <AdaptersGrid adapters={adapters} />
    </div>
  </ListingContainer>
);

export default AdaptersPage;
