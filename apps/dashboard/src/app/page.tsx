import { redirect } from "next/navigation";
import { getOptionalSessionMe } from "@/lib/management-server";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { BuckItMark } from "@/components/brand/buckit-mark";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const { me, apiError } = await getOptionalSessionMe();

  if (apiError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background px-4">
        <Card className="w-full max-w-md border-amber-500/30">
          <CardHeader>
            <BuckItMark className="mb-2" />
            <CardTitle>Management API Unavailable</CardTitle>
            <CardDescription>{apiError}</CardDescription>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Ensure <code>management-api</code> is running and reachable at{" "}
            <code>MANAGEMENT_API_URL</code>.
          </CardContent>
        </Card>
      </main>
    );
  }

  if (!me) {
    redirect("/login");
  }
  if (me.organizations.length === 0) {
    redirect("/onboarding");
  }
  redirect("/overview");
}
