# PacketWalk

Free hands-on labs for Azure networking.

Build Azure networks by click-ops or infrastructure as code, then test them with `ping`, `Test-NetConnection` and `nslookup`, and see why every packet is allowed, dropped or misrouted. Everything is simulated in your browser: nothing is deployed and no Azure subscription is needed.

> PacketWalk is an independent open-source project. It is not affiliated with or endorsed by Microsoft or Amazon Web Services. Azure is a trademark of Microsoft, and AWS is a trademark of Amazon.

## Status

Milestone M0: project skeleton. See the requirements document for the full plan.

## Layout

| Folder | Contents |
| --- | --- |
| `packages/engine` | Topology model, IP allocation, effective routes, NSG evaluation, the packet walk |
| `apps/web` | The site |
| `labs/` | Lab definitions (CC BY 4.0) |

## Develop

```sh
npm install
npm test        # engine unit tests
npm run dev     # local site
npm run build   # production build into apps/web/dist
```

## Deploy

Hosted on Cloudflare Workers (static assets). Every push to `main` deploys through Workers Builds:

- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

## Licences

- Code: [MIT](LICENSE)
- Lab content in `labs/`: [CC BY 4.0](labs/LICENSE)
