import { notFound } from "next/navigation";
import { getCampaign } from "@/lib/email/campaigns";
import { getCampaignReview } from "@/lib/email/campaign-review";
import { CampaignReviewClient } from "@/components/channels/email/review/CampaignReviewClient";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ slug: string }>;
}

export default async function CampaignReviewPage({ params }: PageProps) {
  const { slug } = await params;
  const detail = await getCampaign(slug);
  if (!detail) notFound();
  // Don't fail the page if Qwen errors on cold cache — the engine
  // returns a degraded review (executiveSummary: null) that the client
  // can still render. Wrap defensively in case getCampaign throws too.
  let review;
  try {
    review = await getCampaignReview(slug);
  } catch {
    review = null;
  }
  return <CampaignReviewClient slug={slug} detail={detail} initialReview={review} />;
}
