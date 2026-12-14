"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Loader2, ShieldCheck } from "lucide-react";
import { BuckItMark } from "@/components/brand/buckit-mark";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ManagementApiError, managementClient } from "@/lib/management-client";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const [name, setName] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const isSignup = mode === "signup";

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      if (isSignup) {
        await managementClient.signUpEmail({
          name: name.trim(),
          email: email.trim(),
          password,
        });
      } else {
        await managementClient.signInEmail({
          email: email.trim(),
          password,
        });
      }
      const me = await managementClient.getMe();
      if (me.organizations.length === 0) {
        router.push("/onboarding");
      } else {
        router.push("/overview");
      }
      router.refresh();
    } catch (err) {
      if (err instanceof ManagementApiError) {
        setError(err.message);
      } else {
        setError("Authentication request failed. Check that management-api is running.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-12">
      <div className="w-full max-w-md space-y-6">
        <div className="flex flex-col items-center text-center">
          <BuckItMark className="mb-3" />
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            {isSignup ? "Create your BuckIt account" : "Sign in to BuckIt Control Plane"}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {isSignup
              ? "Initialize multi-tenant storage pools, policies, and S3 access keys."
              : "Manage providers, Drive pools, storage policies, buckets, and access keys."}
          </p>
        </div>

        <Card className="border-border bg-card">
          <CardHeader className="pb-4">
            <CardTitle className="text-base">{isSignup ? "Sign Up" : "Sign In"}</CardTitle>
            <CardDescription>
              Sessions are verified server-side via management-api HTTP-only cookies.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
              {error ? (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}

              {isSignup ? (
                <div className="space-y-1.5">
                  <Label htmlFor="auth-name">Full Name</Label>
                  <Input
                    id="auth-name"
                    name="name"
                    type="text"
                    autoComplete="name"
                    required
                    minLength={2}
                    placeholder="Ada Lovelace"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={submitting}
                  />
                </div>
              ) : null}

              <div className="space-y-1.5">
                <Label htmlFor="auth-email">Work Email</Label>
                <Input
                  id="auth-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  placeholder="owner@acme.buckit.local"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={submitting}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="auth-password">Password</Label>
                <Input
                  id="auth-password"
                  name="password"
                  type="password"
                  autoComplete={isSignup ? "new-password" : "current-password"}
                  required
                  minLength={8}
                  placeholder="Minimum 8 characters"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                />
              </div>

              <Button type="submit" className="w-full" disabled={submitting}>
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    {isSignup ? "Creating account..." : "Signing in..."}
                  </>
                ) : (
                  <>
                    {isSignup ? "Create account & continue" : "Sign in"}
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </>
                )}
              </Button>
            </form>

            <div className="mt-5 flex items-center justify-between border-t border-border pt-4 text-xs text-muted-foreground">
              <span>{isSignup ? "Already have an account?" : "Need a workspace?"}</span>
              <Link
                href={isSignup ? "/login" : "/signup"}
                className="font-medium text-blue-400 hover:text-blue-300 hover:underline"
              >
                {isSignup ? "Sign in" : "Create account"}
              </Link>
            </div>
          </CardContent>
        </Card>

        <p className="flex items-center justify-center gap-1.5 text-center text-xs text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
          Credentials are envelope-encrypted; provider tokens and S3 secrets are never returned.
        </p>
      </div>
    </div>
  );
}
