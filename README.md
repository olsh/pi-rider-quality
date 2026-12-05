# pi-rider-quality

A Pi Coding Agent extension intended to run JetBrains Rider's native Quality Hook at agent checkpoints. This bootstrap is a no-op: no Rider or MCP integration is implemented. See [AGENTS.md](AGENTS.md) for the design requirements and open questions.

## Development

Use Node.js 24 LTS (the CI version). No Rider instance, MCP server, or credentials are needed.

```sh
npm ci
npm run typecheck
```

Pi loads `index.ts` directly through the `pi.extensions` package manifest; there is no separate JavaScript build.
