# PacketWalk

Free hands-on labs for Azure and AWS networking: https://packetwalk.adammc0506.workers.dev

Build networks by click-ops or infrastructure as code, then test them from a terminal on every machine, and see why each packet is allowed, dropped or misrouted. Everything is simulated in your browser: nothing is deployed, and you don't need an Azure subscription or an AWS account.

> PacketWalk is an independent open-source project. It is not affiliated with or endorsed by Microsoft or Amazon Web Services. Azure is a trademark of Microsoft, and AWS is a trademark of Amazon.

## What's in it

| | Azure | AWS |
| --- | --- | --- |
| Networks | Virtual networks, peering, route tables, NAT gateways, Route Server | VPCs, subnets, route tables, internet and NAT gateways, peering, transit gateways |
| Security | NSGs, Azure Firewall, WAF | Security groups, network ACLs, Network Firewall, AWS WAF |
| Names and private access | Private DNS zones, DNS Private Resolver, private endpoints | Private hosted zones, Route 53 Resolver, gateway and interface endpoints |
| Delivery | Load Balancer, Application Gateway, Front Door | Application and Network Load Balancers, CloudFront |
| Hybrid | VPN Gateway, ExpressRoute | Site-to-Site VPN, Direct Connect |
| Identity and governance | RBAC, Conditional Access, management groups, Azure Policy | IAM, Organizations with SCPs, resource shares, a landing zone |
| Troubleshooting | Packet walk, effective routes, terminal | Packet walk, Reachability Analyzer, terminal |
| Code | Bicep and Terraform, a DevOps pipeline | CloudFormation and Terraform (in and out), stacks and change sets, a pipeline |

Both have guided labs, a sandbox and a gallery of finished networks. The Compare page says what each thing is called in the other cloud, and what works differently.

Rules follow the vendors' own documentation, with the page cited in the code. What isn't simulated is said on the page or in the notes under `docs/`.

## Layout

| Folder | Contents |
| --- | --- |
| `packages/engine` | The models and rules, as pure functions with unit tests: `src/azure`, `src/aws` and `src/shared` |
| `apps/web` | The site, in the same three folders. The labs are in `azure/labs.ts` and `aws/labs.ts` |
| `scripts` | Browser checks for a built or live site: `smoke-live.cjs` and `regression.cjs` |
| `docs` | Notes on what was built and which documentation pages it was checked against |
| `labs` | The licence for lab content |

## Develop

```sh
npm install
npm run typecheck
npm test        # engine unit tests
npm run dev     # local site
npm run build   # production build into apps/web/dist
```

The browser checks need Playwright, which isn't a dependency of this repository:

```sh
NODE_PATH=$(npm root -g) node scripts/smoke-live.cjs http://localhost:4173/
NODE_PATH=$(npm root -g) node scripts/regression.cjs http://localhost:4173/
```

## Deploy

Hosted on Cloudflare Workers (static assets). Every push to `main` deploys through Workers Builds:

- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

## Licences

- Code: [MIT](LICENSE)
- Lab content: [CC BY 4.0](labs/LICENSE)
