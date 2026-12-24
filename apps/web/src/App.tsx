import { type BatchIssue, SAMPLE_CSV, isTerminal, parseBatch } from "@quietpay/payout-core";
import { useEffect, useState } from "react";
import { PayoutForm } from "./PayoutForm.tsx";
import { PREVIEW_SCOPE } from "./preview.ts";
import { ReceiptPanel } from "./ReceiptPanel.tsx";
import { VolumePanel } from "./VolumePanel.tsx";
import { type Outcome, type SampleBatch, advance, isHeld, sampleVolume } from "./sample-run.ts";

const STEP_MS = 700;
const EXAMPLE = parseBatch(SAMPLE_CSV);

export function App() {
  const [csv, setCsv] = useState("");
  const [outcome, setOutcome] = useState<Outcome>("delivered");
  const [batches, setBatches] = useState<SampleBatch[]>([]);
  const [blocked, setBlocked] = useState<BatchIssue[]>([]);
  const [selected, setSelected] = useState(0);

  const draft = parseBatch(csv);
  const last = batches.at(-1);
  const current = last?.csv === csv ? last : undefined;
  const running = last !== undefined && !isTerminal(last.status);

  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => setBatches((all) => all.map((batch, i) => (i === all.length - 1 ? advance(batch) : batch))), STEP_MS);
    return () => clearTimeout(timer);
  }, [running, last?.status]);

  const changeCsv = (next: string) => {
    setCsv(next);
    setBlocked([]);
    setSelected(0);
  };

  const run = () => {
    const checked = parseBatch(csv, undefined, (id) => isHeld(batches, id));
    setBlocked(checked.issues);
    if (!checked.ok) return;
    const { rows, totalRaw } = checked;
    setBatches([...batches, { csv, rows, totalRaw, outcome, status: "awaiting_payment", updatedAt: new Date().toISOString() }]);
  };

  const rows = draft.rows.length > 0 ? draft.rows : EXAMPLE.rows;
  const row = rows[selected] ?? rows[0];

  return (
    <>
      <header className="top">
        <a className="wordmark" href="/">
          <img src="/favicon.svg" alt="" width="28" height="28" />
          QuietPay
        </a>
        <p className="mode" data-testid="mode-badge">
          Devnet preview
        </p>
      </header>

      <main>
        <div className="intro">
          <h1>Pay your team from one CSV</h1>
          <p>Check a USDC payout for up to 20 people on Solana, see the exact cost, and try it as a sample with a receipt for each person.</p>
          <p className="scope" data-testid="preview-scope">
            {PREVIEW_SCOPE}
          </p>
        </div>

        <PayoutForm
          csv={csv}
          draft={draft}
          current={current}
          running={running}
          blocked={blocked}
          outcome={outcome}
          selected={selected}
          onCsv={changeCsv}
          onOutcome={setOutcome}
          onRun={run}
          onSelect={setSelected}
        />

        <div className="side">
          {row && <ReceiptPanel key={`${row.externalId}-${current?.updatedAt ?? "draft"}`} row={row} batch={current} />}
          {batches.length > 0 && <VolumePanel volume={sampleVolume(batches)} />}
        </div>
      </main>

      <footer>
        <dl>
          <div>
            <dt>Your keys stay with you</dt>
            <dd>QuietPay never asks for a private key or a seed phrase. No wallet connects to this site yet, and production volume is $0.</dd>
          </div>
          <div>
            <dt>What routing does</dt>
            <dd>Reduces casual linkability; public-chain history remains visible.</dd>
          </div>
          <div>
            <dt>Know the risk</dt>
            <dd>MultiHopper has not published an audit report yet. Do not send more than you can afford to lose.</dd>
          </div>
        </dl>
      </footer>
    </>
  );
}
