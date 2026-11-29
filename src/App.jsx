import { useState, useEffect, useRef } from "react";
import { createClient } from "genlayer-js";
import { studionet } from "genlayer-js/chains";

const CONTRACT =
  import.meta.env.VITE_CONTRACT_ADDRESS ||
  "0xB53BD557B2C35151301D3F0423c9E7FDBD311Ef0";
const reader = createClient({ chain: studionet });

const STRATEGIES = [
  { name: "A", est: (c) => c.estimateTransactionFees() },
  {
    name: "B",
    est: (c) =>
      c.estimateTransactionFees({
        leaderTimeunitsAllocation: 100n,
        validatorTimeunitsAllocation: 200n,
        totalMessageFees: 0n,
        rotations: [1n],
      }),
  },
  {
    name: "C",
    est: (c) =>
      c.estimateTransactionFees({
        leaderTimeunitsAllocation: 100n,
        validatorTimeunitsAllocation: 200n,
        executionBudgetPerRound: 1000000n,
        totalMessageFees: 0n,
        appealRounds: 1n,
        rotations: [1n, 1n],
      }),
  },
];

const toWei = (s) => {
  const n = Number(s);
  if (!(n > 0)) return 0n;
  return BigInt(Math.round(n * 1e6)) * 10n ** 12n;
};
const gen = (wei) => String(Number(wei) / 1e18);
const short = (a) => a.slice(0, 6) + "..." + a.slice(-4);
const DECIDED = ["ACCEPTED", "REJECTED", "PARTIAL"];
const errText = (e) => String((e && (e.shortMessage || e.message)) || e).slice(0, 220);

export default function App() {
  const writer = useRef(null);
  const [account, setAccount] = useState("");
  const [count, setCount] = useState(0);
  const [id, setId] = useState("");
  const [ag, setAg] = useState(null);
  const [worker, setWorker] = useState("");
  const [spec, setSpec] = useState("");
  const [amount, setAmount] = useState("");
  const [url, setUrl] = useState("");
  const [decision, setDecision] = useState("PARTIAL");
  const [percent, setPercent] = useState("50");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const read = (fn, args = []) =>
    reader.readContract({ address: CONTRACT, functionName: fn, args });

  async function loadCount() {
    const n = Number(await read("get_agreement_count"));
    setCount(n);
    return n;
  }
  async function load(i) {
    const raw = await read("get_agreement", [BigInt(i)]);
    if (raw === "NOT_FOUND") {
      setAg(null);
      setMsg("Agreement not found.");
      return null;
    }
    const a = JSON.parse(raw);
    setAg(a);
    setId(String(i));
    return a;
  }
  useEffect(() => { loadCount().catch(() => {}); }, []);

  async function connect() {
    if (!window.ethereum) return setMsg("Install a wallet first.");
    const [addr] = await window.ethereum.request({ method: "eth_requestAccounts" });
    writer.current = createClient({ chain: studionet, account: addr, provider: window.ethereum });
    try { await writer.current.connect("studionet"); } catch (e) {}
    setAccount(addr);
    setMsg("Wallet connected.");
  }

  async function send(fn, args, opts = {}) {
    if (!writer.current) return setMsg("Connect your wallet first.");
    setBusy(true);
    try {
      if (opts.check) {
        const err = await opts.check();
        if (err) return setMsg(err);
      }
      let receipt = null;
      let used = "";
      const tried = [];
      for (const s of STRATEGIES) {
        try {
          setMsg("Estimating fees (mode " + s.name + ")...");
          const est = await s.est(writer.current);
          const fees = { distribution: est.distribution, feeValue: est.feeValue };
          setMsg("Confirm in your wallet (fee deposit about " + gen(est.feeValue) + " GEN, mode " + s.name + ")...");
          const hash = await writer.current.writeContract({
            address: CONTRACT,
            functionName: fn,
            args,
            value: opts.value || 0n,
            fees,
          });
          setMsg("Waiting for validators (can take a minute)...");
          receipt = await writer.current.waitForTransactionReceipt({
            hash, status: "ACCEPTED", retries: 120, interval: 5000,
          });
          used = s.name;
          break;
        } catch (e) {
          const t = errText(e);
          if (/reject|denied|cancel/i.test(t)) throw e;
          tried.push("[" + s.name + "] " + t);
        }
      }
      if (!receipt) throw new Error(tried.join("  ||  "));
      const res = receipt.txExecutionResultName;
      if (typeof res === "string" && res.includes("ERROR")) {
        throw new Error("The contract rejected this action (" + res + ").");
      }
      const n = await loadCount();
      await load(fn === "create_agreement" ? n - 1 : id);
      setMsg("Done (fee mode " + used + ").");
    } catch (e) {
      setMsg("Error: " + errText(e));
    } finally {
      setBusy(false);
    }
  }

  const me = account.toLowerCase();
  const isClient = ag && ag.client.toLowerCase() === me;
  const isWorker = ag && ag.worker.toLowerCase() === me;
  const fresh = () => load(id);

  const create = () =>
    send("create_agreement", [worker.trim(), spec.trim()], {
      value: toWei(amount),
      check: async () => {
        if (!/^0x[0-9a-fA-F]{40}$/.test(worker.trim())) return "Worker must be a valid address.";
        if (worker.trim().toLowerCase() === me) return "Worker must differ from you.";
        if (spec.trim().length < 5) return "Describe what must be delivered.";
        if (toWei(amount) === 0n) return "Enter an amount above zero.";
        return "";
      },
    });
  const cancel = () =>
    send("cancel_agreement", [BigInt(id)], {
      check: async () => {
        const a = await fresh();
        return !a || a.status !== "PENDING" ? "Only a pending agreement can be cancelled." : "";
      },
    });
  const submit = () =>
    send("submit_deliverable", [BigInt(id), url.trim()], {
      check: async () => {
        const a = await fresh();
        if (!a || a.status !== "PENDING") return "Not waiting for a deliverable.";
        if (!/^https?:\/\//.test(url.trim())) return "Link must start with http:// or https://";
        return "";
      },
    });
  const evaluate = () =>
    send("evaluate_deliverable", [BigInt(id)], {
      check: async () => {
        const a = await fresh();
        return !a || a.status !== "SUBMITTED" ? "Nothing to evaluate." : "";
      },
    });
  const propose = () =>
    send("propose_resolution", [BigInt(id), decision, BigInt(Number(percent) || 0)], {
      check: async () => {
        const a = await fresh();
        return !a || a.status !== "SUBMITTED" ? "Proposals only work after submission." : "";
      },
    });
  const release = () =>
    send("release_funds", [BigInt(id)], {
      check: async () => {
        const a = await fresh();
        if (!a || !DECIDED.includes(a.status)) return "Not decided yet.";
        return a.settled ? "Funds were already released." : "";
      },
    });

  const party = isClient || isWorker;
  const cls = ag && (ag.status === "ACCEPTED" ? "ok" : ag.status === "REJECTED" ? "bad" : "");

  return (
    <div className="wrap">
      <h1>Deliverable Escrow</h1>
      <p className="sub">
        Lock funds for a job. GenLayer validators read the delivered web page,
        compare it with the agreement and decide the payout.
      </p>

      <div className="card">
        {account ? <div className="mono">Connected: {account}</div>
          : <button onClick={connect}>Connect wallet</button>}
        <div className="mono">Network: GenLayer Studio · Contract: {CONTRACT} · Agreements: {count}</div>
        <div className="msg">{msg}</div>
      </div>

      <div className="card">
        <b>1. Create an agreement (you are the client)</b>
        <input placeholder="Worker address 0x..." value={worker} onChange={(e) => setWorker(e.target.value)} />
        <textarea rows={3} placeholder="What must the delivered page contain?" value={spec} onChange={(e) => setSpec(e.target.value)} />
        <input placeholder="Amount in GEN to lock, e.g. 0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <button disabled={busy} onClick={create}>Create and lock funds</button>
      </div>

      <div className="card">
        <b>2. Open an agreement</b>
        <input placeholder="Agreement ID" value={id} onChange={(e) => setId(e.target.value)} />
        <button disabled={id === ""} onClick={() => load(id).catch(() => setMsg("Agreement not found."))}>Load</button>
      </div>

      {ag && (
        <div className="card">
          <b>Agreement #{ag.id}</b>{" "}
          <span className={"tag " + cls}>
            {ag.status}{ag.status === "PARTIAL" ? ` ${ag.partial_percent}%` : ""}
          </span>
          <div className="row">{ag.spec}</div>
          <div className="mono">Locked: {gen(ag.amount)} GEN</div>
          <div className="mono">Client: {short(ag.client)}{isClient ? " (you)" : ""}</div>
          <div className="mono">Worker: {short(ag.worker)}{isWorker ? " (you)" : ""}</div>
          {ag.deliverable_url && <div className="mono">Delivery: {ag.deliverable_url}</div>}
          {ag.settled && <div className="row">Funds released.</div>}

          {ag.status === "PENDING" && isWorker && (
            <>
              <input placeholder="Link to the delivered work (https://...)" value={url} onChange={(e) => setUrl(e.target.value)} />
              <button disabled={busy} onClick={submit}>Submit deliverable</button>
            </>
          )}
          {ag.status === "PENDING" && isClient && (
            <button disabled={busy} onClick={cancel}>Cancel and refund</button>
          )}
          {ag.status === "SUBMITTED" && party && (
            <>
              <div className="row">
                <button disabled={busy} onClick={evaluate}>Evaluate with validators</button>
              </div>
              <div className="mono">No evaluation? Both sides can agree on the same outcome:</div>
              <select value={decision} onChange={(e) => setDecision(e.target.value)}>
                <option>ACCEPTED</option><option>PARTIAL</option><option>REJECTED</option>
              </select>
              {decision === "PARTIAL" && (
                <input placeholder="Worker share % (snaps to 25, 50 or 75)" value={percent} onChange={(e) => setPercent(e.target.value)} />
              )}
              <button disabled={busy} onClick={propose}>Propose this outcome</button>
              <div className="mono">
                Client proposed: {ag.client_proposal || "-"} · Worker proposed: {ag.worker_proposal || "-"}
              </div>
            </>
          )}
          {DECIDED.includes(ag.status) && !ag.settled && (
            <button disabled={busy} onClick={release}>Release funds</button>
          )}
        </div>
      )}
    </div>
  );
}
