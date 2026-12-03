"use client";

import Link from "next/link";
import {
  CodeBlock,
  CodeBlockBody,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFilename,
  CodeBlockFiles,
  CodeBlockHeader,
  CodeBlockItem,
} from "@/components/ui/shadcn-io/code-block";

const claudeCodeConfig = `{
  "mcpServers": {
    "wraps": {
      "command": "npx",
      "args": ["-y", "@wraps.dev/mcp"],
      "env": {
        "AWS_REGION": "us-east-1"
      }
    }
  }
}`;

const claudeDesktopConfig = `{
  "mcpServers": {
    "wraps": {
      "command": "npx",
      "args": ["-y", "@wraps.dev/mcp"],
      "env": {
        "AWS_REGION": "us-east-1",
        "AWS_PROFILE": "your-aws-profile"
      }
    }
  }
}`;

const hostedClaudeCodeCommand = `claude mcp add --transport http wraps-hosted https://api.wraps.dev/mcp --header "Authorization: Bearer $WRAPS_API_KEY"`;

const hostedConfig = `{
  "mcpServers": {
    "wraps-hosted": {
      "type": "http",
      "url": "https://api.wraps.dev/mcp",
      "headers": {
        "Authorization": "Bearer wraps_..."
      }
    }
  }
}`;

function ConfigBlock({
  filename,
  code,
  language = "json",
}: {
  filename: string;
  code: string;
  language?: string;
}) {
  return (
    <CodeBlock
      className="h-auto"
      data={[{ language, filename, code }]}
      defaultValue={language}
    >
      <CodeBlockHeader>
        <CodeBlockFiles>
          {(item) => (
            <CodeBlockFilename key={item.language} value={item.language}>
              {item.filename}
            </CodeBlockFilename>
          )}
        </CodeBlockFiles>
        <CodeBlockCopyButton />
      </CodeBlockHeader>
      <CodeBlockBody>
        {(item) => (
          <CodeBlockItem
            key={item.language}
            lineNumbers={false}
            value={item.language}
          >
            <CodeBlockContent language={item.language}>
              {item.code}
            </CodeBlockContent>
          </CodeBlockItem>
        )}
      </CodeBlockBody>
    </CodeBlock>
  );
}

export function McpSetupSection() {
  return (
    <section className="py-16 sm:py-24">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="mb-12 max-w-3xl">
          <h2 className="mb-3 font-bold text-3xl tracking-tight sm:text-4xl">
            Local or hosted. One config block either way.
          </h2>
          <p className="text-lg text-muted-foreground">
            The local server resolves AWS credentials from your environment, the
            same chain the AWS CLI uses, and needs no API key. One difference
            from the CLI: it reads the region from its own environment, so set{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
              AWS_REGION
            </code>{" "}
            (or{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
              AWS_DEFAULT_REGION
            </code>
            ) in the MCP config or the local server won't start.
          </p>
        </div>

        <h3 className="mb-4 font-medium text-muted-foreground text-sm uppercase tracking-wide">
          Local · npx -y @wraps.dev/mcp
        </h3>

        <div className="grid gap-6 lg:grid-cols-2">
          <div>
            <h3 className="mb-3 font-medium text-muted-foreground text-sm uppercase tracking-wide">
              Claude Code — project root
            </h3>
            <ConfigBlock code={claudeCodeConfig} filename=".mcp.json" />
            <p className="mt-3 text-muted-foreground text-sm">
              Claude Code inherits your shell's AWS environment, so credentials
              carry over. Region doesn't come from your AWS profile, so pin it
              here.
            </p>
          </div>

          <div>
            <h3 className="mb-3 font-medium text-muted-foreground text-sm uppercase tracking-wide">
              Claude Desktop, Cursor, Windsurf
            </h3>
            <ConfigBlock
              code={claudeDesktopConfig}
              filename="claude_desktop_config.json"
            />
            <p className="mt-3 text-muted-foreground text-sm">
              GUI clients don't inherit your shell, so pass the region and
              profile explicitly. Full per-client setup lives in{" "}
              <Link
                className="text-brand-text underline decoration-brand/30 underline-offset-4 hover:decoration-brand/60"
                href="/docs/mcp-reference"
              >
                the MCP reference
              </Link>
              .
            </p>
            <p className="mt-3 text-muted-foreground text-sm">
              Both servers are published to the official MCP Registry as{" "}
              <code className="text-foreground">dev.wraps/email</code> and{" "}
              <code className="text-foreground">dev.wraps/docs</code>, and are
              listed on Smithery:{" "}
              <a
                className="text-brand-text underline decoration-brand/30 underline-offset-4 hover:decoration-brand/60"
                href="https://smithery.ai/servers/wraps/email"
                rel="noopener noreferrer"
                target="_blank"
              >
                wraps/email
              </a>{" "}
              and{" "}
              <a
                className="text-brand-text underline decoration-brand/30 underline-offset-4 hover:decoration-brand/60"
                href="https://smithery.ai/servers/wraps/docs"
                rel="noopener noreferrer"
                target="_blank"
              >
                wraps/docs
              </a>
              .
            </p>
          </div>
        </div>

        <div className="mt-14 mb-6 max-w-3xl">
          <h3 className="mb-2 font-medium text-muted-foreground text-sm uppercase tracking-wide">
            Hosted · api.wraps.dev/mcp
          </h3>
          <p className="text-muted-foreground">
            Nothing to install and no AWS credentials. Send a Wraps API key as{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
              Authorization: Bearer wraps_...
            </code>
            ; a session token from{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
              wraps auth login
            </code>{" "}
            gets 401. The server is named{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
              wraps-hosted
            </code>{" "}
            so it can sit beside the local{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
              wraps
            </code>{" "}
            entry.
          </p>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <div>
            <h4 className="mb-3 font-medium text-muted-foreground text-sm uppercase tracking-wide">
              Claude Code
            </h4>
            <ConfigBlock
              code={hostedClaudeCodeCommand}
              filename="terminal"
              language="bash"
            />
          </div>
          <div>
            <h4 className="mb-3 font-medium text-muted-foreground text-sm uppercase tracking-wide">
              Clients that read an http entry
            </h4>
            <ConfigBlock code={hostedConfig} filename=".mcp.json" />
            <p className="mt-3 text-muted-foreground text-sm">
              Keep the key out of a config file you commit. Cursor takes the
              entry without <code className="text-foreground">type</code>, in
              your user-level{" "}
              <code className="text-foreground">~/.cursor/mcp.json</code>. The{" "}
              <Link
                className="text-brand-text underline decoration-brand/30 underline-offset-4 hover:decoration-brand/60"
                href="/docs/mcp-reference#hosted-mcp"
              >
                MCP reference
              </Link>{" "}
              covers the hosted server in full.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
