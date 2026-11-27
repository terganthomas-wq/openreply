import DemoUnavailable from "@/components/demo-unavailable";
import { isReviewDemo } from "@/lib/review-login/demo-access";
import { getCurrentWorkspaceContext } from "@/lib/workspace-access";

// B1: Diagnostics shows instance-wide data, which the app review's demo
// workspace must not see. Its API refuses the demo too
// (app/api/admin/diagnostics/route.ts); this keeps the page from asking.
export default async function DiagnosticsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const context = await getCurrentWorkspaceContext();
  if (isReviewDemo(context)) return <DemoUnavailable />;
  return children;
}
