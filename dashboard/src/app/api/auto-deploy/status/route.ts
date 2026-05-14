import { NextResponse } from "next/server";
import {
  readDeployStatus,
  readLaunchctlState,
  readLogTail,
} from "@/lib/auto-deploy";
import { withRouteAuth } from "@/lib/route-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRouteAuth(async () => {
  const [status, launchctl, logTail] = await Promise.all([
    readDeployStatus(),
    readLaunchctlState(),
    readLogTail(20),
  ]);
  return NextResponse.json({ status, launchctl, logTail });
});
