import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth/auth-form";
import { getOptionalSessionMe } from "@/lib/management-server";

export const dynamic = "force-dynamic";

export default async function SignupPage() {
  const { me } = await getOptionalSessionMe();
  if (me) {
    redirect(me.organizations.length === 0 ? "/onboarding" : "/overview");
  }
  return <AuthForm mode="signup" />;
}
