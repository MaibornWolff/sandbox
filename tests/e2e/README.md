# End-to-end tests

Run the core suite from the repository root on a host with a working runtime:

```bash
bun run test:e2e                      # Use your configured runtime
bun run test:e2e:microsandbox         # Use a private VM store
bun run test:e2e:podman --file network.test.ts --test-name-pattern 'allowed domain'
```

You can also select `test:e2e:docker` or `test:e2e:apple-container`.
Add `--extended` to run the slow tests instead of the core suite.
Use `bun run test:e2e --help` for all options.

For [Microsandbox](../../docs/MICROSANDBOX.md), use the runner above instead of `bun test` to keep tests out of your normal VM store.

See [CI triggers](../../contributing/CI.md#merge-gates) and [test fixture rules](AGENTS.md).
