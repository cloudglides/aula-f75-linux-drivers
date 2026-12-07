# web

The WebHID controller app (Next.js). Setup, usage and troubleshooting are in the [top-level README](../README.md); wire details are in [docs/PROTOCOL.md](../docs/PROTOCOL.md).

```bash
bun install
bun dev             # http://localhost:3000, Chromium-based browsers only
bun test            # unit tests
bunx tsc --noEmit   # typecheck
bun run lint
bun run build
```

Layout:

- `src/lib/` — protocol and device logic, no React (`f75.ts` transport, `f75-layout.ts` config-region layout, `webhid.ts` per-connection dispatch)
- `src/hooks/useKeyboard.ts` — connection state for the UI
- `src/components/` — one panel per tab
- `tests/fixtures/` — factory keybind templates used by the tests
