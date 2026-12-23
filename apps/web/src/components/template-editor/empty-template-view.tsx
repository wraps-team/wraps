import { Code2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";

/** The Visual view of a template with no source yet. */
export function EmptyTemplateView({
  starting,
  onStart,
  onOpenCode,
}: {
  /** The blank email is being saved. */
  starting: boolean;
  onStart: () => void;
  onOpenCode: () => void;
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>This template is empty</EmptyTitle>
        <EmptyDescription>
          Start with a headline and a line of text, then edit them here.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center gap-2">
        <Button disabled={starting} onClick={onStart} size="sm">
          {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Start with a blank email
        </Button>
        <Button
          disabled={starting}
          onClick={onOpenCode}
          size="sm"
          variant="outline"
        >
          <Code2 className="h-4 w-4" />
          Open in Code
        </Button>
      </EmptyContent>
    </Empty>
  );
}
