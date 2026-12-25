import { type BatchIssue, type BatchResult, CSV_COLUMNS, type HostedConfig, SAMPLE_CSV, formatUsdc, shortAddress } from "@quietpay/payout-core";
import { type DragEvent, useRef, useState } from "react";
import { CostLadder } from "./CostLadder.tsx";
import { LiveQuote } from "./LiveQuote.tsx";
import { MainnetPanel } from "./MainnetPanel.tsx";
import { MAINNET_SCOPE, PREVIEW_SCOPE } from "./preview.ts";
import { RunStatus } from "./RunStatus.tsx";
import type { Outcome, SampleBatch } from "./sample-run.ts";

interface Props {
  config: HostedConfig;
  csv: string;
  draft: BatchResult;
  current: SampleBatch | undefined;
  running: boolean;
  blocked: BatchIssue[];
  outcome: Outcome;
  selected: number;
  onCsv: (csv: string) => void;
  onOutcome: (outcome: Outcome) => void;
  onRun: () => void;
  onSelect: (index: number) => void;
}

const OUTCOMES: { value: Outcome; label: string }[] = [
  { value: "delivered", label: "Everyone is paid" },
  { value: "screening_refused", label: "Screening refuses a wallet" },
];

export function PayoutForm(props: Props) {
  const { config, csv, draft, current, running, blocked, outcome, selected, onCsv, onOutcome, onRun, onSelect } = props;
  const [editing, setEditing] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const started = csv !== "" || editing;
  const issues = csv === "" ? [] : draft.issues;
  const isMainnet = config.cluster === "mainnet-beta" && config.liveEnabled;

  const readFile = async (file: File | undefined) => {
    if (file) onCsv(await file.text());
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    if (!running) void readFile(event.dataTransfer.files[0]);
  };

  return (
    <section className="card form" aria-labelledby="payout-title" onDragOver={(event) => event.preventDefault()} onDrop={drop}>
      <div className="card-head">
        <h2 id="payout-title">Who are you paying?</h2>
        {started && (
          <div className="links">
            <button type="button" className="link" disabled={running} onClick={() => setEditing(!editing)}>
              {editing ? "Hide CSV" : "Edit CSV"}
            </button>
            <button
              type="button"
              className="link"
              disabled={running}
              onClick={() => {
                onCsv("");
                setEditing(false);
              }}
            >
              Clear
            </button>
          </div>
        )}
      </div>

      <input
        ref={fileInput}
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={(event) => {
          void readFile(event.target.files?.[0]);
          event.target.value = "";
        }}
      />

      {!started && (
        <div className="drop">
          <p className="drop-title">Drop your payout CSV here</p>
          <p className="drop-columns">{CSV_COLUMNS.join(", ")}</p>
          <div className="drop-actions">
            <button type="button" className="primary" onClick={() => onCsv(SAMPLE_CSV)}>
              Load 5-person sample
            </button>
            <button type="button" className="secondary" onClick={() => fileInput.current?.click()}>
              Choose a file
            </button>
            <button type="button" className="secondary" onClick={() => setEditing(true)}>
              Paste CSV
            </button>
          </div>
        </div>
      )}

      {editing && (
        <label className="editor">
          <span>Payout CSV</span>
          <textarea
            value={csv}
            rows={8}
            spellCheck={false}
            disabled={running}
            placeholder={CSV_COLUMNS.join(",")}
            onChange={(event) => onCsv(event.target.value)}
          />
        </label>
      )}

      {issues.length > 0 && <Issues title={issues.length === 1 ? "Fix 1 problem to continue" : `Fix ${issues.length} problems to continue`} issues={issues} />}

      {draft.rows.length > 0 && (
        <>
          <ul className="people" aria-label="Recipients">
            {draft.rows.map((row, index) => (
              <li key={`${row.externalId}-${index}`}>
                <button type="button" aria-pressed={index === selected} onClick={() => onSelect(index)}>
                  <span className="who">
                    <strong>{row.name}</strong>
                    <span>{row.purpose}</span>
                  </span>
                  <span className="wallet">{shortAddress(row.wallet)}</span>
                  <span className="amount">{formatUsdc(row.amountRaw)}</span>
                </button>
              </li>
            ))}
          </ul>

          <CostLadder totalRaw={draft.totalRaw} people={draft.rows.length} />
          {issues.length === 0 && (
            <LiveQuote key={`${config.cluster}-${draft.totalRaw}-${draft.rows.length}`} totalRaw={draft.totalRaw} people={draft.rows.length} cluster={config.cluster} />
          )}

          {isMainnet && issues.length === 0 && <MainnetPanel key={csv} config={config} rows={draft.rows} />}

          {current && <RunStatus batch={current} />}
          {blocked.length > 0 && <Issues title="Blocked. These people are already in a payout" issues={blocked} />}

          <div className="run">
            <fieldset disabled={running}>
              <legend>Sample ending</legend>
              {OUTCOMES.map(({ value, label }) => (
                <label key={value}>
                  <input type="radio" name="outcome" checked={outcome === value} onChange={() => onOutcome(value)} />
                  <span>{label}</span>
                </label>
              ))}
            </fieldset>
            <button type="button" className="primary wide" disabled={running || issues.length > 0} onClick={onRun}>
              {running ? "Running sample" : current ? "Run the same file again" : "Run sample payout"}
            </button>
            <p className="note">The sample runs in this browser and moves no money. {isMainnet ? MAINNET_SCOPE : PREVIEW_SCOPE}</p>
          </div>
        </>
      )}
    </section>
  );
}

function Issues({ title, issues }: { title: string; issues: BatchIssue[] }) {
  return (
    <div className="issues" role="alert">
      <strong>{title}</strong>
      <ul>
        {issues.map((issue) => (
          <li key={`${issue.code}-${issue.line ?? 0}`}>
            {issue.line !== null && <span className="line">Line {issue.line}</span>}
            {issue.message}
          </li>
        ))}
      </ul>
    </div>
  );
}
