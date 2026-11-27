import DemoUnavailable from "@/components/demo-unavailable";
import { isReviewDemo } from "@/lib/review-login/demo-access";
import { getCurrentWorkspaceContext } from "@/lib/workspace-access";

// B1: no service keys (API & MCP) in the app review's demo workspace. Its
// API refuses the demo too (app/api/integrations/keys/route.ts).
export default async function IntegrationsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const context = await getCurrentWorkspaceContext();
  if (isReviewDemo(context)) return <DemoUnavailable />;
  return children;
}
