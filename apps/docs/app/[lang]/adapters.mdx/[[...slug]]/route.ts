import { notFound } from "next/navigation";
import {
  adaptersSource,
  getAdapterLLMText,
} from "@/lib/geistdocs/adapters-source";

export async function GET(
  _req: Request,
  { params }: RouteContext<"/[lang]/adapters.mdx/[[...slug]]">
) {
  const { slug, lang } = await params;
  const page = adaptersSource.getPage(slug, lang);

  if (!page) {
    notFound();
  }

  return new Response(await getAdapterLLMText(page), {
    headers: {
      "Content-Type": "text/markdown",
    },
  });
}

export const generateStaticParams = () => adaptersSource.generateParams();
