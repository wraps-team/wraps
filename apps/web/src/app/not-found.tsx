import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <div className="text-center">
        <h1 className="font-bold text-4xl">404</h1>
        <p className="mt-2 text-muted-foreground">Page not found</p>
        <Button className="mt-4" render={<Link href="/" />}>
          Go Home
        </Button>
      </div>
    </div>
  );
}
