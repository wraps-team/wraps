import { Button as BaseButton } from "@wraps/ui/components/ui/button";
import { markButtonComponent } from "@wraps/ui/lib/render";
import type * as React from "react";

export { buttonVariants } from "@wraps/ui/components/ui/button";

function Button({
  size = "touch",
  ...props
}: React.ComponentProps<typeof BaseButton>) {
  return <BaseButton size={size} {...props} />;
}

// Lets a trigger or Close part keep type="button" on this wrapper: it is a
// separate function from the package Button, so it needs its own marker.
markButtonComponent(Button);

export { Button };
