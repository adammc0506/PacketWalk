# PacketWalk: working notes for whoever builds next

PacketWalk is a free, open-source, browser-only simulator for learning Azure and AWS networking.
Live at https://packetwalk.adammc0506.workers.dev (Cloudflare Workers static assets; every push to
`main` deploys via Workers Builds in about two minutes). The full requirements live in the
"Azure networking lab platform — requirements" doc; this file is the short version.

## Rules

- Lightweight: everything is data plus pure functions in the browser. No servers, no emulated VMs.
- Full capability: aim for each cloud's real behaviour and limits. When unsure of a rule, check
  Microsoft Learn or docs.aws.amazon.com and cite it in a code comment. A wrong rule teaches people the wrong thing.
- Own branding only: portal-like layout, but no Microsoft or AWS logos, icons, console
  screenshots or claims of affiliation.
- Before every push: `npm run typecheck && npm test && npm run build` must pass.
- After a push, check the live site (wait ~2 minutes) and fix anything broken straight away. The host
  is on the session allowlist, so curl and Playwright (headless Chromium) can open it; add `?v=N`.
  Always run `NODE_PATH=$(npm root -g) node scripts/smoke-live.cjs` as part of that check: on an iPhone-sized
  screen and a short desktop window it checks the page renders without console errors and that the side menu
  scrolls on its own down to its last link (a user reported it couldn't scroll). A FAIL line is a broken site:
  fix it before anything else. Add new checks there when something breaks that a script can catch.
  Then run `scripts/regression.cjs` the same way (45 s): menu, resource pages, labs, gallery and old saves still work. Run both against
  a local copy of the build before pushing too.
- Commit author: `PacketWalk <noreply@packetwalk.dev>`.

- Don't break what works, and be right by vendor documentation: both come before speed. The checks are in
  `docs/aws-build.md`, "Never break what works; be right by vendor docs".

## Layout

- Three folders in both `packages/engine/src` and `apps/web/src`: `azure`, `aws`, and `shared` for code both clouds need. `azure` and `aws` never import
  from each other. The engine exports Azure names directly and AWS ones under `aws.`
- `packages/engine/src/azure`: model (`types.ts`), NSGs, effective routes, packet walk (`walk.ts`), validation, Bicep/Terraform export (`iac.ts`).
  `shared`: IP maths, YAML and HCL readers. Unit tests in `packages/engine/test`.
- Addresses (`apps/web/src/shared/nav.ts`): Azure pages at `#/azure/...` via `href()`, shared pages at `#/labs`, `#/welcome` via `sharedHref()`. Old addresses redirect.
- `apps/web/src`: React + Vite portal-style UI. `main.tsx` (shell), `azure/store.tsx` (topology in localStorage), `azure/pages/*`,
  `azure/guide.tsx` + `azure/labs.ts` (guided labs), `azure/pages/topology.tsx` (SVG map).

## Done

- Azure: finished 2026-12-24. Notes per feature: `docs/azure-notes.md` (long; search it, don't read it all).
- AWS: finished 2026-12-31. Rules, decisions and notes per step: `docs/aws-build.md` (long; search it).

## Next, in order

Nothing planned. The checks and working rules in `docs/aws-build.md` still apply to every change.

## Needs a human

- Buying a domain. Real-Azure and real-AWS validation of exported templates. Anything auto mode blocks.
- Turning off the scheduled task "PacketWalk AWS build (B)": the build is finished, and a scheduled run isn't allowed to do it (2026-12-31). (A) is off.
