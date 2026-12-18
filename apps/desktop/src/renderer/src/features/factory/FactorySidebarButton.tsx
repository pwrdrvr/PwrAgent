import { useState } from "react";
import { formatFactoryError } from "./prepare-for-merge";

export function FactorySidebarButton({ open }: { open: () => Promise<void> }) {
  const [error, setError] = useState<string>();
  return (
    <>
      <button
        className="runtime-identity__button runtime-identity__factory"
        type="button"
        aria-label="Open Factory"
        title="Open Factory — prepare pull requests, review decisions, and start briefs"
        onClick={() => {
          setError(undefined);
          void open().catch((cause: unknown) => setError(formatFactoryError(cause, "Could not open Factory.")));
        }}
      >
        <svg className="runtime-identity__factory-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2 13V7l4 2.5V7l4 2.5V4h4v9H2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
        <span>Factory</span>
      </button>
      {error ? <span role="alert" className="sidebar-error">{error}</span> : null}
    </>
  );
}
