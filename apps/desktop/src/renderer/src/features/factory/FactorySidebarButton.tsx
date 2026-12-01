import { useState } from "react";

export function FactorySidebarButton({ open }: { open: () => Promise<void> }) {
  const [error, setError] = useState<string>();
  return (
    <>
      <button className="runtime-identity__button runtime-identity__factory" type="button" aria-label="Open Factory" onClick={() => {
        setError(undefined);
        void open().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Could not open Factory"));
      }}>Factory</button>
      {error ? <span role="alert" className="sidebar-error">{error}</span> : null}
    </>
  );
}
