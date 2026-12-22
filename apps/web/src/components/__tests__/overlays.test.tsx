/**
 * Overlay primitives (dialog, alert-dialog, sheet, drawer, popover,
 * hover-card, tooltip, CommandDialog).
 *
 * These pin what users of the wrappers can observe: roles and names, opening
 * and closing by mouse and keyboard, where focus goes, which dismissals a
 * caller can refuse, and the HTML a server renders for a trigger that is not
 * a button. They do not look at which library renders them.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@wraps/ui/components/ui/alert-dialog";
import { Button } from "@wraps/ui/components/ui/button";
import { CommandDialog } from "@wraps/ui/components/ui/command";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@wraps/ui/components/ui/dialog";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "@wraps/ui/components/ui/drawer";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@wraps/ui/components/ui/hover-card";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@wraps/ui/components/ui/popover";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "@wraps/ui/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@wraps/ui/components/ui/tooltip";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button as AppButton } from "@/components/ui/button";

// jsdom has no ResizeObserver; popups and cmdk construct one.
class ResizeObserverStub {
  observe() {
    // no-op
  }
  unobserve() {
    // no-op
  }
  disconnect() {
    // no-op
  }
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {
    // no-op
  };
}

afterEach(() => {
  cleanup();
});

function DialogExample({
  onOpenChange,
}: {
  onOpenChange?: (open: boolean, details: { reason: string }) => void;
}) {
  return (
    <Dialog onOpenChange={onOpenChange}>
      <DialogTrigger render={<Button>Open dialog</Button>} />
      <DialogContent>
        <DialogTitle>Create contact</DialogTitle>
        <DialogDescription>Add someone to your list.</DialogDescription>
        <input aria-label="Email" />
        <button type="button">Save</button>
      </DialogContent>
    </Dialog>
  );
}

describe("Dialog", () => {
  it("opens from a Button trigger as a dialog named by its title", async () => {
    const user = userEvent.setup();
    render(<DialogExample />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Open dialog" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Create contact",
    });
    expect(dialog).toHaveAccessibleDescription("Add someone to your list.");
    expect(dialog).toHaveAttribute("data-open");
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<DialogExample />);
    const trigger = screen.getByRole("button", { name: "Open dialog" });
    await user.click(trigger);
    await screen.findByRole("dialog");

    await user.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
  });

  it("keeps Tab inside the dialog", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Outside</button>
        <DialogExample />
      </>
    );
    await user.click(screen.getByRole("button", { name: "Open dialog" }));
    const dialog = await screen.findByRole("dialog");

    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
    for (let i = 0; i < 6; i++) {
      await user.tab({ shift: true });
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
  });

  it("closes from the built-in Close button", async () => {
    const user = userEvent.setup();
    render(<DialogExample />);
    await user.click(screen.getByRole("button", { name: "Open dialog" }));
    await user.click(await screen.findByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
  });

  it("reports why it asks to close, and a caller can refuse", async () => {
    const user = userEvent.setup();
    const reasons: string[] = [];
    render(
      <Dialog
        defaultOpen
        onOpenChange={(open, details) => {
          if (!open) {
            reasons.push(details.reason);
            details.cancel();
          }
        }}
      >
        <DialogContent>
          <DialogTitle>Stay</DialogTitle>
          <DialogDescription>Refuses to close.</DialogDescription>
        </DialogContent>
      </Dialog>
    );
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(reasons).toEqual(["escape-key"]);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("is controlled by open", async () => {
    const { rerender } = render(
      <Dialog open={false}>
        <DialogContent>
          <DialogTitle>Controlled</DialogTitle>
          <DialogDescription>Controlled.</DialogDescription>
        </DialogContent>
      </Dialog>
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rerender(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Controlled</DialogTitle>
          <DialogDescription>Controlled.</DialogDescription>
        </DialogContent>
      </Dialog>
    );
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });
});

function AlertExample({
  onConfirm,
  keepOpen = false,
}: {
  onConfirm: () => void;
  keepOpen?: boolean;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button>Delete</Button>} />
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete contact?</AlertDialogTitle>
          <AlertDialogDescription>
            This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              if (keepOpen) {
                event.preventDefault();
              }
              onConfirm();
            }}
            variant="destructive"
          >
            Confirm delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

describe("AlertDialog", () => {
  it("opens as an alertdialog and moves focus into it", async () => {
    const user = userEvent.setup();
    render(<AlertExample onConfirm={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Delete" }));

    const dialog = await screen.findByRole("alertdialog", {
      name: "Delete contact?",
    });
    // jsdom reports no pointer type, so UI SDK treats the open as touch and
    // focuses the dialog itself. Focus landing on Cancel is checked in the
    // browser.
    await waitFor(() =>
      expect(dialog).toContainElement(document.activeElement as HTMLElement)
    );
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<AlertExample onConfirm={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "Delete" });
    await user.click(trigger);
    await screen.findByRole("alertdialog");

    await user.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
  });

  it("is not closed by a press outside it", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Outside</button>
        <AlertExample onConfirm={vi.fn()} />
      </>
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await screen.findByRole("alertdialog");

    await user.click(document.body);

    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("Action runs its handler and closes the dialog", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<AlertExample onConfirm={onConfirm} />);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(
      await screen.findByRole("button", { name: "Confirm delete" })
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    );
  });

  it("Action keeps the dialog open when its handler calls preventDefault", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<AlertExample keepOpen onConfirm={onConfirm} />);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(
      await screen.findByRole("button", { name: "Confirm delete" })
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("Cancel closes the dialog without running Action", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<AlertExample onConfirm={onConfirm} />);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    );
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe("Sheet", () => {
  function SheetExample({ side }: { side?: "left" | "right" }) {
    return (
      <Sheet>
        <SheetTrigger render={<Button>Open sheet</Button>} />
        <SheetContent side={side}>
          <SheetTitle>Contact details</SheetTitle>
          <SheetDescription>Everything about them.</SheetDescription>
          <button type="button">Edit</button>
        </SheetContent>
      </Sheet>
    );
  }

  it("opens as a dialog, traps Tab, and Escape returns focus to the trigger", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Outside</button>
        <SheetExample />
      </>
    );
    const trigger = screen.getByRole("button", { name: "Open sheet" });
    await user.click(trigger);
    const sheet = await screen.findByRole("dialog", {
      name: "Contact details",
    });

    for (let i = 0; i < 5; i++) {
      await user.tab();
      expect(sheet).toContainElement(document.activeElement as HTMLElement);
    }

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
  });

  it.each(["left", "right"] as const)(
    "opens from the %s with its content and a way to close it",
    async (side) => {
      const user = userEvent.setup();
      render(<SheetExample side={side} />);
      await user.click(screen.getByRole("button", { name: "Open sheet" }));
      const sheet = await screen.findByRole("dialog", {
        name: "Contact details",
      });
      expect(
        within(sheet).getByRole("button", { name: "Edit" })
      ).toBeInTheDocument();
      await user.keyboard("{Escape}");
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      );
    }
  );
});

describe("Drawer", () => {
  it.each(["top", "right", "bottom", "left"] as const)(
    "renders from the %s edge",
    async (direction) => {
      render(
        <Drawer defaultOpen direction={direction}>
          <DrawerTrigger>Open</DrawerTrigger>
          <DrawerContent>
            <DrawerTitle>Drawer title</DrawerTitle>
            <DrawerDescription>Drawer body.</DrawerDescription>
          </DrawerContent>
        </Drawer>
      );
      const drawer = await screen.findByRole("dialog", {
        name: "Drawer title",
      });
      expect(drawer).toHaveAttribute("data-side", direction);
    }
  );

  it("defaults to the bottom edge", async () => {
    render(
      <Drawer defaultOpen>
        <DrawerContent>
          <DrawerTitle>Bottom</DrawerTitle>
          <DrawerDescription>Body.</DrawerDescription>
        </DrawerContent>
      </Drawer>
    );
    expect(await screen.findByRole("dialog")).toHaveAttribute(
      "data-side",
      "bottom"
    );
  });
});

describe("Popover", () => {
  it("opens from a Button trigger and closes on Escape, returning focus", async () => {
    const user = userEvent.setup();
    render(
      <Popover>
        <PopoverTrigger render={<Button>Filter</Button>} />
        <PopoverContent>
          <p>Pick a range</p>
        </PopoverContent>
      </Popover>
    );
    const trigger = screen.getByRole("button", { name: "Filter" });
    await user.click(trigger);
    expect(await screen.findByText("Pick a range")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByText("Pick a range")).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
  });

  it("stays open on a press outside when the caller cancels that close", async () => {
    const user = userEvent.setup();
    render(
      <Popover
        onOpenChange={(open, details) => {
          if (!open && details.reason === "outside-press") {
            details.cancel();
          }
        }}
      >
        <PopoverTrigger render={<Button>Edit</Button>} />
        <PopoverContent>
          <p>Edge details</p>
        </PopoverContent>
      </Popover>
    );
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByText("Edge details");

    await user.click(document.body);

    expect(screen.getByText("Edge details")).toBeInTheDocument();
  });

  it("closes on a press outside by default", async () => {
    const user = userEvent.setup();
    render(
      <Popover>
        <PopoverTrigger render={<Button>Edit</Button>} />
        <PopoverContent>
          <p>Edge details</p>
        </PopoverContent>
      </Popover>
    );
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByText("Edge details");

    await user.click(document.body);

    await waitFor(() =>
      expect(screen.queryByText("Edge details")).not.toBeInTheDocument()
    );
  });
});

describe("Tooltip", () => {
  it("shows on keyboard focus and hides on blur", async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger render={<Button>Copy</Button>} />
          <TooltipContent>Copy to clipboard</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    await user.tab();

    expect(screen.getByRole("button", { name: "Copy" })).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Copy to clipboard"
    );

    await user.tab();
    await waitFor(() =>
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument()
    );
  });

  it("shows on hover with no delay", async () => {
    const user = userEvent.setup();
    render(
      <Tooltip>
        <TooltipTrigger render={<Button>Hover me</Button>} />
        <TooltipContent>Hovered</TooltipContent>
      </Tooltip>
    );
    await user.hover(screen.getByRole("button", { name: "Hover me" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Hovered");
  });
});

describe("HoverCard", () => {
  it("opens when the pointer rests on the link and keeps the link", async () => {
    const user = userEvent.setup();
    render(
      <HoverCard delay={0}>
        <HoverCardTrigger render={<a href="/pricing">Upgrade</a>} />
        <HoverCardContent>Plan details</HoverCardContent>
      </HoverCard>
    );
    const link = screen.getByRole("link", { name: "Upgrade" });
    expect(link).toHaveAttribute("href", "/pricing");

    await user.hover(link);

    expect(await screen.findByText("Plan details")).toBeInTheDocument();
  });
});

// UI SDK's button behaviour server-renders type="button" on whatever element a
// part renders. A link or a span must not carry it; our Button must, or a
// trigger Button inside a form would submit it (Button defaults to "submit").
const triggerParts: Array<[string, (target: ReactElement) => ReactElement]> = [
  [
    "TooltipTrigger",
    (target) => (
      <Tooltip>
        <TooltipTrigger render={target} />
        <TooltipContent>tip</TooltipContent>
      </Tooltip>
    ),
  ],
  [
    "PopoverTrigger",
    (target) => (
      <Popover>
        <PopoverTrigger render={target} />
        <PopoverContent>body</PopoverContent>
      </Popover>
    ),
  ],
  [
    "DialogTrigger",
    (target) => (
      <Dialog>
        <DialogTrigger render={target} />
        <DialogContent>
          <DialogTitle>t</DialogTitle>
          <DialogDescription>d</DialogDescription>
        </DialogContent>
      </Dialog>
    ),
  ],
  [
    "AlertDialogTrigger",
    (target) => (
      <AlertDialog>
        <AlertDialogTrigger render={target} />
        <AlertDialogContent>
          <AlertDialogTitle>t</AlertDialogTitle>
          <AlertDialogDescription>d</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    ),
  ],
  [
    "SheetTrigger",
    (target) => (
      <Sheet>
        <SheetTrigger render={target} />
        <SheetContent>
          <SheetTitle>t</SheetTitle>
          <SheetDescription>d</SheetDescription>
        </SheetContent>
      </Sheet>
    ),
  ],
  [
    "DrawerTrigger",
    (target) => (
      <Drawer>
        <DrawerTrigger render={target} />
        <DrawerContent>
          <DrawerTitle>t</DrawerTitle>
          <DrawerDescription>d</DrawerDescription>
        </DrawerContent>
      </Drawer>
    ),
  ],
];

const closeParts: Array<[string, (target: ReactElement) => ReactElement]> = [
  [
    "DialogClose",
    (target) => (
      <Dialog defaultOpen>
        <DialogContent showCloseButton={false}>
          <DialogTitle>t</DialogTitle>
          <DialogDescription>d</DialogDescription>
          <DialogClose render={target} />
        </DialogContent>
      </Dialog>
    ),
  ],
  [
    "SheetClose",
    (target) => (
      <Sheet defaultOpen>
        <SheetContent hideCloseButton>
          <SheetTitle>t</SheetTitle>
          <SheetDescription>d</SheetDescription>
          <SheetClose render={target} />
        </SheetContent>
      </Sheet>
    ),
  ],
  [
    "AlertDialogCancel",
    (target) => (
      <AlertDialog defaultOpen>
        <AlertDialogContent>
          <AlertDialogTitle>t</AlertDialogTitle>
          <AlertDialogDescription>d</AlertDialogDescription>
          <AlertDialogCancel render={target} />
        </AlertDialogContent>
      </AlertDialog>
    ),
  ],
];

function firstTag(html: string, tag: string) {
  return html.match(new RegExp(`<${tag}\\b[^>]*>`))?.[0] ?? "";
}

describe.each([
  ["trigger", triggerParts],
  ["close", closeParts],
] as const)("a %s part rendered server-side", (_kind, parts) => {
  describe.each(parts)("%s", (_name, build) => {
    it("gives a span no type", () => {
      const tag = firstTag(
        renderToString(build(<span data-probe>go</span>)),
        "span"
      );
      expect(tag).toContain("data-probe");
      expect(tag).not.toMatch(/\btype=/);
      expect(tag).not.toMatch(/\sdisabled(=|\s|>)/);
    });

    it("gives a link no type and no button role", () => {
      const tag = firstTag(renderToString(build(<a href="/x">go</a>)), "a");
      expect(tag).toContain('href="/x"');
      expect(tag).not.toMatch(/\btype=/);
      expect(tag).not.toMatch(/role="button"/);
    });

    it.each([
      ["package Button", Button],
      ["app Button (apps/web/src/components/ui/button)", AppButton],
    ])(
      'gives the %s type="button", so it cannot submit a form',
      (_label, Target) => {
        expect(renderToString(build(<Target>go</Target>))).toMatch(
          /<button\b[^>]*\btype="button"[^>]*>\s*go/
        );
      }
    );
  });
});

describe.each([
  ["package Button", Button],
  ["app Button", AppButton],
])("a trigger %s inside a form", (_label, Target) => {
  it("does not submit the form", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) =>
      event.preventDefault()
    );
    render(
      <form onSubmit={onSubmit}>
        <Tooltip>
          <TooltipTrigger render={<Target>Hint</Target>} />
          <TooltipContent>tip</TooltipContent>
        </Tooltip>
        <Popover>
          <PopoverTrigger render={<Target>Pick</Target>} />
          <PopoverContent>body</PopoverContent>
        </Popover>
        <Dialog>
          <DialogTrigger render={<Target>Open</Target>} />
          <DialogContent>
            <DialogTitle>t</DialogTitle>
            <DialogDescription>d</DialogDescription>
          </DialogContent>
        </Dialog>
        <AlertDialog>
          <AlertDialogTrigger render={<Target>Alert</Target>} />
          <AlertDialogContent>
            <AlertDialogTitle>t</AlertDialogTitle>
            <AlertDialogDescription>d</AlertDialogDescription>
            <AlertDialogCancel>Stop</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>
        <Sheet>
          <SheetTrigger render={<Target>Slide</Target>} />
          <SheetContent>
            <SheetTitle>t</SheetTitle>
            <SheetDescription>d</SheetDescription>
            <SheetClose>Shut</SheetClose>
          </SheetContent>
        </Sheet>
      </form>
    );
    await user.click(screen.getByRole("button", { name: "Hint" }));
    await user.click(screen.getByRole("button", { name: "Pick" }));
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Alert" }));
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    await user.click(screen.getByRole("button", { name: "Slide" }));
    await user.click(await screen.findByRole("button", { name: "Shut" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

// UI SDK renders overlay content where the component sits, so content inside a
// form, a table cell or a button group inherits that ancestor's CSS, selectors
// and form. The wrappers render it into <body> instead, as Radix did.
describe("overlay content placement", () => {
  const surroundings = (content: HTMLElement) =>
    content.closest("form, td, [data-slot=button-group]");

  const overlays: Array<[string, ReactElement, string?]> = [
    [
      "Dialog",
      <Dialog defaultOpen key="d">
        <DialogContent>
          <DialogTitle>t</DialogTitle>
          <DialogDescription>d</DialogDescription>
        </DialogContent>
      </Dialog>,
      "dialog",
    ],
    [
      "AlertDialog",
      <AlertDialog defaultOpen key="a">
        <AlertDialogContent>
          <AlertDialogTitle>t</AlertDialogTitle>
          <AlertDialogDescription>d</AlertDialogDescription>
          <AlertDialogCancel>Stop</AlertDialogCancel>
        </AlertDialogContent>
      </AlertDialog>,
      "alertdialog",
    ],
    [
      "Sheet",
      <Sheet defaultOpen key="s">
        <SheetContent>
          <SheetTitle>t</SheetTitle>
          <SheetDescription>d</SheetDescription>
        </SheetContent>
      </Sheet>,
      "dialog",
    ],
    [
      "Drawer",
      <Drawer defaultOpen key="r">
        <DrawerContent>
          <DrawerTitle>t</DrawerTitle>
          <DrawerDescription>d</DrawerDescription>
        </DrawerContent>
      </Drawer>,
      "dialog",
    ],
    [
      "Popover",
      <Popover defaultOpen key="p">
        <PopoverTrigger>open</PopoverTrigger>
        <PopoverContent>popover body</PopoverContent>
      </Popover>,
      "dialog",
    ],
    [
      "HoverCard",
      <HoverCard defaultOpen key="h">
        <HoverCardTrigger render={<a href="/x">who</a>} />
        <HoverCardContent>card body</HoverCardContent>
      </HoverCard>,
    ],
    [
      "Tooltip",
      <Tooltip key="t">
        <TooltipTrigger>hint</TooltipTrigger>
        <TooltipContent>tip body</TooltipContent>
      </Tooltip>,
    ],
  ];

  it.each(overlays)(
    "%s content is not inside the form, cell or button group around it",
    async (_name, overlay, role) => {
      const { container } = render(
        <form>
          <table>
            <tbody>
              <tr>
                <td>
                  <div data-slot="button-group">{overlay}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </form>
      );
      await waitFor(() => {
        const content = role
          ? screen.getByRole(role)
          : (document.querySelector(
              "[data-slot=hover-card-content], [data-slot=tooltip-content]"
            ) as HTMLElement);
        expect(content).toBeTruthy();
        expect(container).not.toContainElement(content);
        expect(surroundings(content)).toBeNull();
      });
    }
  );

  it("a popover's buttons do not submit the form around its trigger", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) =>
      event.preventDefault()
    );
    render(
      <form onSubmit={onSubmit}>
        <Popover>
          <PopoverTrigger render={<Button type="button">Open</Button>} />
          <PopoverContent>
            <Button>Untyped inside</Button>
          </PopoverContent>
        </Popover>
      </form>
    );
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.click(
      await screen.findByRole("button", { name: "Untyped inside" })
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("a modal dialog", () => {
  it("makes the page behind it inert", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Outside</button>
        <DialogExample />
      </>
    );
    await user.click(screen.getByRole("button", { name: "Open dialog" }));
    const dialog = await screen.findByRole("dialog");
    const outside = screen.getByRole("button", { name: "Outside" });

    // jsdom has no inert behaviour, so read the property the SDK sets.
    const inert = (el: Element | null) => {
      for (let node = el; node; node = node.parentElement) {
        if ((node as HTMLElement & { inert?: boolean }).inert === true) {
          return true;
        }
      }
      return false;
    };
    await waitFor(() => expect(inert(outside)).toBe(true));
    expect(inert(dialog)).toBe(false);
  });
});

describe("HoverCardTrigger", () => {
  it("server-renders a plain link", () => {
    const html = renderToString(
      <HoverCard>
        <HoverCardTrigger render={<a href="/x">go</a>} />
        <HoverCardContent>body</HoverCardContent>
      </HoverCard>
    );
    const tag = firstTag(html, "a");
    expect(tag).toContain('href="/x"');
    expect(tag).not.toMatch(/\btype=/);
  });
});

describe("CommandDialog", () => {
  it("is a dialog named by its title with the palette inside", async () => {
    render(
      <CommandDialog open title="Command Palette">
        <input aria-label="Search" />
      </CommandDialog>
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Command Palette",
    });
    expect(dialog).toContainElement(screen.getByLabelText("Search"));
  });
});
