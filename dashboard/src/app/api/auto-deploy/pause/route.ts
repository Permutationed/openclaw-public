import { autoDeployActionRoute, bootoutAutoDeploy } from "@/lib/auto-deploy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (req: Request) => autoDeployActionRoute(req, bootoutAutoDeploy);
