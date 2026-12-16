import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { nextFreeIp, usableAddresses } from "@packetwalk/engine";
import "./styles.css";

function SubnetCheck() {
  const [subnet, setSubnet] = useState("10.1.1.0/24");
  let result: string;
  try {
    result = `First VM IP: ${nextFreeIp(subnet, []) ?? "none free"} · usable addresses: ${usableAddresses(subnet)}`;
  } catch (e) {
    result = (e as Error).message;
  }
  return (
    <section className="card">
      <h2>Engine check</h2>
      <label htmlFor="subnet">Subnet</label>
      <input id="subnet" value={subnet} onChange={(e) => setSubnet(e.target.value)} />
      <p className="result">{result}</p>
    </section>
  );
}

function App() {
  return (
    <main>
      <header>
        <h1>PacketWalk</h1>
        <p className="tagline">Free hands-on labs for Azure networking.</p>
      </header>
      <p>
        Build Azure networks by click-ops or code, then test them with ping, Test-NetConnection and nslookup.
        Everything runs in your browser. Coming soon.
      </p>
      <SubnetCheck />
      <footer>
        Open source. Not affiliated with or endorsed by Microsoft. Azure is a trademark of Microsoft.
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
