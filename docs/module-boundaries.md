# Module boundaries

Run `npm ci` and `npm run check:boundaries` with Node 22 and stable Cargo. This
uses the TypeScript compiler's project resolution and `cargo metadata --locked
--no-deps`. No server, keychain or user SSH configuration is involved. The
frontend CI job runs the check on pull requests and on the merge queue. Its
failure fails **CI summary**. `npm test` includes negative policy fixtures.

## Who owns what

| Module | Owns | Permitted dependencies |
| --- | --- | --- |
| Desktop App and mobile shell | Lifecycle, tabs, selecting the current pane and routing actions | Feature views, UI controls, library APIs |
| Desktop and mobile features | Presentation, confirmation and interaction | Library APIs and controls. Mobile can reuse the shared controls listed in the checker |
| UI controls | Focus, keyboard interaction, layout and presentation | Other controls and libraries |
| Library policy | Retry, remote edit decisions, target matching, directory following, transfer outcomes and workspace fit | Library helpers and type-only adapter contracts |
| Platform adapters | Tauri IPC, preview stand-ins, platform services | Native APIs and data contracts. Window, version and drag events have narrowly scoped view exceptions |
| easyssh-core, easyssh-ssh, crypto and protocol | Models, validated system commands, protocol implementations and cryptographic primitives | No other production workspace crates |
| easyssh-engine | Leases, channel scheduling, transfers and the journal, usable in a mobile process | Core, crypto, SSH, store, sync and vault |
| easysshd | Desktop session lifetime, engine selection, IPC and OS process adapters | Engine, data and protocol crates |
| Tauri shell | Native UI glue, storage, desktop daemon client and mobile integration | Client-side crates and platform plugins |
| easyssh-server | Independently deployed sync service | Crypto and sync only. Client test fixtures can use it as a dev dependency |

`scripts/check-boundaries.mjs` holds the exact production edge list and the
small shared-view and native API exceptions. All declared targets, optional
dependencies and build dependencies count. Dev dependencies are excluded.
The check examines direct static imports, exports, type references, literal
dynamic imports and require calls in production TS/TSX. Computed module
names are rejected. Vite globs are limited to static JSON data. It does not infer
runtime message flows. Keep command routing and ownership covered by tests.
A new crate or cross-layer edge should include a reason, a rule update here
and a failing fixture for the reverse dependency in the same review.

## State ownership

- A **host** identifies saved settings. Reuse an authenticated connection only
  within the same resolved login and transport. A transport may serve several
  terminals, files and tunnels.
- A **connection attempt** owns its interactive prompts and retry decision.
  A host, tab or window is too broad to identify the attempt.
- A **pane** owns its working directory. A tab's file browser follows its
  focused pane. A directory or file action must stay with its source tab.
- A **transfer** owns cancellation, progress, resume evidence and verification.
  Completion alone is insufficient evidence of a matching checksum.
- An **edit** owns the downloaded baseline and any unsent changes. A failed
  write must leave a recoverable copy. Closing a view is not permission to
  abandon an unsynchronised change.
